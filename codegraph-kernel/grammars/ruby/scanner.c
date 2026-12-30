#include "tree_sitter/alloc.h"
#include "tree_sitter/array.h"
#include "tree_sitter/parser.h"

#include <string.h>
#include <wctype.h>

typedef enum {
    LINE_BREAK,
    NO_LINE_BREAK,

    // Delimited literals
    SIMPLE_SYMBOL,
    STRING_START,
    SYMBOL_START,
    SUBSHELL_START,
    REGEX_START,
    STRING_ARRAY_START,
    SYMBOL_ARRAY_START,
    HEREDOC_BODY_START,
    STRING_CONTENT,
    HEREDOC_CONTENT,
    STRING_END,
    HEREDOC_BODY_END,
    HEREDOC_START,

    // Whitespace-sensitive tokens
    FORWARD_SLASH,
    BLOCK_AMPERSAND,
    SPLAT_STAR,
    UNARY_MINUS,
    UNARY_MINUS_NUM,
    BINARY_MINUS,
    BINARY_STAR,
    SINGLETON_CLASS_LEFT_ANGLE_LEFT_ANGLE,
    HASH_KEY_SYMBOL,
    IDENTIFIER_SUFFIX,
    CONSTANT_SUFFIX,
    HASH_SPLAT_STAR_STAR,
    BINARY_STAR_STAR,
    ELEMENT_REFERENCE_BRACKET,
    SHORT_INTERPOLATION,

    NONE
} TokenType;

typedef Array(uint8_t) HeredocWord;

typedef struct {
    TokenType type;
    int32_t open_delimiter;
    int32_t close_delimiter;
    int32_t nesting_depth;
    bool allows_interpolation;
} Literal;

typedef enum {
    HEREDOC_PENDING,
    HEREDOC_NEW_BODY,
    HEREDOC_IN_LITERAL,
    HEREDOC_RESUMED,
    HEREDOC_AT_END_WORD,
    HEREDOC_CONTINUED_AFTER_CHILD,
    HEREDOC_ESCAPED_AFTER_CHILD,
    HEREDOC_EXPRESSION_CONTINUED_AFTER_CHILD,
} HeredocState;

typedef enum {
    HEREDOC_PLAIN,
    HEREDOC_DASH,
    HEREDOC_SQUIGGLY,
    HEREDOC_PENDING_INDENT,
    HEREDOC_ZERO_INDENT,
} HeredocIndent;

// Code points from the opener's line ending to the verified marker, then
// through the marker itself. Both are zero for an unverified body.
typedef struct {
    uint32_t body;
    uint32_t marker;
} HeredocSpan;

typedef struct {
    HeredocWord word; // UTF-8 bytes, also used in the serialized scanner state.
    HeredocIndent indent;
    bool allows_interpolation;
    HeredocState state;
    bool unmatchable; // No saved word, distinct from a quoted empty word.
    HeredocSpan verified;
} Heredoc;

typedef struct {
    bool has_leading_whitespace;
    Array(Literal) literal_stack;
    Array(Heredoc) open_heredocs;
} Scanner;

const char NON_IDENTIFIER_CHARS[] = {
    '\0', '\n', '\r', '\t', ' ', ':', ';', '`',  '"', '\'', '@', '$', '#', '.', ',', '|', '^', '&',
    '<',  '=',  '>',  '+',  '-', '*', '/', '\\', '%', '?',  '!', '~', '(', ')', '[', ']', '{', '}',
};

static inline void skip(Scanner *scanner, TSLexer *lexer) {
    scanner->has_leading_whitespace = true;
    lexer->advance(lexer, true);
}

static inline void advance(TSLexer *lexer) { lexer->advance(lexer, false); }

static inline void reset(Scanner *scanner) {
    array_delete(&scanner->literal_stack);
    for (uint32_t i = 0; i < scanner->open_heredocs.size; i++) {
        array_delete(&array_get(&scanner->open_heredocs, i)->word);
    }
    array_delete(&scanner->open_heredocs);
}

static inline unsigned serialize_unmatchable_heredoc(HeredocState state, char *buffer, unsigned offset) {
    // A zero count followed by a state keeps the remaining body opaque until EOF.
    buffer[offset++] = 0;
    buffer[offset++] = (char)state;
    return offset;
}

static inline unsigned serialize_oversized_heredoc(Scanner *scanner, char *buffer, unsigned offset) {
    for (uint32_t i = 0; i < scanner->open_heredocs.size; i++) {
        const HeredocWord *word = &array_get(&scanner->open_heredocs, i)->word;
        for (uint32_t j = 0; j < word->size; j++) {
            if (word->contents[j] >= 0x80) {
                return serialize_unmatchable_heredoc(scanner->open_heredocs.contents[0].state, buffer, offset);
            }
        }
    }
    return 0;
}

static inline bool heredoc_word_fits(unsigned offset, uint32_t length) {
    // Reserve three flag bytes and the word length without adding to length.
    const unsigned limit = TREE_SITTER_SERIALIZATION_BUFFER_SIZE - 3 - sizeof(uint32_t);
    return offset < limit && length < limit - offset;
}

static inline unsigned serialize(Scanner *scanner, char *buffer) {
    unsigned size = 0;

    if (scanner->literal_stack.size * 5 + 2 >= TREE_SITTER_SERIALIZATION_BUFFER_SIZE) {
        return 0;
    }

    buffer[size++] = (char)scanner->literal_stack.size;
    for (uint32_t i = 0; i < scanner->literal_stack.size; i++) {
        Literal *literal = array_get(&scanner->literal_stack, i);
        buffer[size++] = literal->type;
        buffer[size++] = (char)literal->open_delimiter;
        buffer[size++] = (char)literal->close_delimiter;
        buffer[size++] = (char)literal->nesting_depth;
        buffer[size++] = (char)literal->allows_interpolation;
    }

    unsigned heredoc_offset = size;
    buffer[size++] = (char)scanner->open_heredocs.size;
    for (uint32_t i = 0; i < scanner->open_heredocs.size; i++) {
        Heredoc *heredoc = array_get(&scanner->open_heredocs, i);
        if (heredoc->verified.marker && scanner->open_heredocs.size == 1 && !scanner->literal_stack.size) {
            // Extend the zero-count state only for a verified standalone opener.
            buffer[heredoc_offset] = 0;
            buffer[size++] = (char)heredoc->state;
            memcpy(&buffer[size], &heredoc->verified, sizeof(HeredocSpan));
            return size + sizeof(HeredocSpan);
        }
        if (heredoc->unmatchable) {
            return serialize_unmatchable_heredoc(heredoc->state, buffer, heredoc_offset);
        }
        if (!heredoc_word_fits(size, heredoc->word.size)) {
            return serialize_oversized_heredoc(scanner, buffer, heredoc_offset);
        }
        buffer[size++] = (char)heredoc->indent;
        buffer[size++] = (char)heredoc->allows_interpolation;
        buffer[size++] = (char)heredoc->state;
        memcpy(&buffer[size], &heredoc->word.size, sizeof(uint32_t));
        size += sizeof(uint32_t);
        if (heredoc->word.size > 0) {
            memcpy(&buffer[size], heredoc->word.contents, heredoc->word.size);
            size += heredoc->word.size;
        }
    }

    return size;
}

static inline void deserialize(Scanner *scanner, const char *buffer, unsigned length) {
    unsigned size = 0;
    scanner->has_leading_whitespace = false;
    reset(scanner);

    if (length == 0) {
        return;
    }

    uint8_t literal_depth = buffer[size++];
    for (unsigned j = 0; j < literal_depth; j++) {
        Literal literal = {0};
        literal.type = (TokenType)(buffer[size++]);
        literal.open_delimiter = (unsigned char)buffer[size++];
        literal.close_delimiter = (unsigned char)buffer[size++];
        literal.nesting_depth = (unsigned char)buffer[size++];
        literal.allows_interpolation = buffer[size++];
        array_push(&scanner->literal_stack, literal);
    }

    uint8_t open_heredoc_count = buffer[size++];
    if (open_heredoc_count == 0 && size < length) {
        Heredoc heredoc = {0};
        heredoc.unmatchable = true;
        heredoc.state = (HeredocState)buffer[size++];
        if (length - size == sizeof(HeredocSpan)) {
            memcpy(&heredoc.verified, &buffer[size], sizeof(HeredocSpan));
            size += sizeof(HeredocSpan);
        }
        array_push(&scanner->open_heredocs, heredoc);
    }
    for (unsigned j = 0; j < open_heredoc_count; j++) {
        Heredoc heredoc = {0};
        heredoc.indent = (HeredocIndent)buffer[size++];
        heredoc.allows_interpolation = buffer[size++];
        heredoc.state = (HeredocState)buffer[size++];

        heredoc.word = (HeredocWord)array_new();
        uint32_t word_length;
        memcpy(&word_length, &buffer[size], sizeof(uint32_t));
        size += sizeof(uint32_t);
        if (word_length > 0) {
            array_reserve(&heredoc.word, word_length);
            memcpy(heredoc.word.contents, &buffer[size], word_length);
            heredoc.word.size = word_length;
            size += word_length;
        }
        array_push(&scanner->open_heredocs, heredoc);
    }

    assert(size == length);
}

// Pending children precede their started parent, in opener order. Siblings
// of that parent remain behind it until its body ends.
static inline uint32_t first_started_heredoc(const Scanner *scanner) {
    uint32_t index = 0;
    while (index < scanner->open_heredocs.size && scanner->open_heredocs.contents[index].state == HEREDOC_PENDING) {
        index++;
    }
    return index;
}

static inline bool start_heredoc_body(Scanner *scanner, TSLexer *lexer) {
    scanner->open_heredocs.contents[0].state = HEREDOC_NEW_BODY;
    lexer->result_symbol = HEREDOC_BODY_START;
    return true;
}

static inline bool at_line_ending(const TSLexer *lexer) {
    return lexer->lookahead == '\n' || lexer->lookahead == '\r';
}

static inline bool scan_pending_heredoc_line(Scanner *scanner, TSLexer *lexer, TokenType content, bool has_content) {
    // Keep the line ending available for a zero-width body start. A bare CR
    // is literal text and does not start the child.
    lexer->mark_end(lexer);
    if (lexer->lookahead == '\r') {
        advance(lexer);
        if (lexer->lookahead != '\n') return false;
    }
    if (!has_content) return start_heredoc_body(scanner, lexer);
    lexer->result_symbol = content;
    return true;
}

static inline bool scan_whitespace(Scanner *scanner, TSLexer *lexer, const bool *valid_symbols) {
    bool heredoc_body_start_is_valid = scanner->open_heredocs.size > 0 && scanner->open_heredocs.contents[0].state == HEREDOC_PENDING &&
                                       valid_symbols[HEREDOC_BODY_START];
    uint32_t parent_index = heredoc_body_start_is_valid ? first_started_heredoc(scanner) : scanner->open_heredocs.size;
    bool nested_body_start_is_valid = parent_index < scanner->open_heredocs.size;
    bool crossed_newline = false;

    for (;;) {
        if (!valid_symbols[NO_LINE_BREAK] && valid_symbols[LINE_BREAK] && lexer->is_at_included_range_start(lexer)) {
            lexer->mark_end(lexer);
            lexer->result_symbol = LINE_BREAK;
            return true;
        }

        switch (lexer->lookahead) {
            case ' ':
            case '\t':
                skip(scanner, lexer);
                break;
            case '\r':
                if (heredoc_body_start_is_valid && !nested_body_start_is_valid) {
                    return start_heredoc_body(scanner, lexer);
                }
                // A nested opener in Ruby code can be followed by a bare
                // carriage return before the actual line ending.
                skip(scanner, lexer);
                break;
            case '\n':
                if (heredoc_body_start_is_valid) {
                    return start_heredoc_body(scanner, lexer);
                } else if (!valid_symbols[NO_LINE_BREAK] && valid_symbols[LINE_BREAK] && !crossed_newline) {
                    lexer->mark_end(lexer);
                    advance(lexer);
                    crossed_newline = true;
                } else {
                    skip(scanner, lexer);
                }
                break;
            case '\\':
                if (nested_body_start_is_valid) {
                    skip(scanner, lexer);
                } else {
                    advance(lexer);
                }
                if (lexer->lookahead == '\r') {
                    skip(scanner, lexer);
                }
                // Ruby reads the child at this physical newline even
                // when the surrounding expression continues.
                if (nested_body_start_is_valid && lexer->lookahead == '\n') {
                    scanner->open_heredocs.contents[parent_index].state = HEREDOC_EXPRESSION_CONTINUED_AFTER_CHILD;
                    return start_heredoc_body(scanner, lexer);
                }
                if (iswspace(lexer->lookahead)) {
                    skip(scanner, lexer);
                } else {
                    return false;
                }
                break;
            default:
                if (crossed_newline) {
                    if (lexer->lookahead != '.' && lexer->lookahead != '&' && lexer->lookahead != '#') {
                        lexer->result_symbol = LINE_BREAK;
                    } else if (lexer->lookahead == '.') {
                        // Don't return LINE_BREAK for the call operator (`.`) but do return one for range
                        // operators
                        // (`..` and `...`)
                        advance(lexer);
                        if (!lexer->eof(lexer) && lexer->lookahead == '.') {
                            lexer->result_symbol = LINE_BREAK;
                        } else {
                            return false;
                        }
                    }
                }
                return true;
        }
    }
}

static inline bool scan_operator(TSLexer *lexer) {
    switch (lexer->lookahead) {
        // <, <=, <<, <=>
        case '<':
            advance(lexer);
            if (lexer->lookahead == '<') {
                advance(lexer);
            } else if (lexer->lookahead == '=') {
                advance(lexer);
                if (lexer->lookahead == '>') {
                    advance(lexer);
                }
            }
            return true;

        // >, >=, >>
        case '>':
            advance(lexer);
            if (lexer->lookahead == '>' || lexer->lookahead == '=') {
                advance(lexer);
            }
            return true;

        // ==, ===, =~
        case '=':
            advance(lexer);
            if (lexer->lookahead == '~') {
                advance(lexer);
                return true;
            }
            if (lexer->lookahead == '=') {
                advance(lexer);
                if (lexer->lookahead == '=') {
                    advance(lexer);
                }
                return true;
            }
            return false;

        // +, -, ~, +@, -@, ~@
        case '+':
        case '-':
        case '~':
            advance(lexer);
            if (lexer->lookahead == '@') {
                advance(lexer);
            }
            return true;

        // ..
        case '.':
            advance(lexer);
            if (lexer->lookahead == '.') {
                advance(lexer);
                return true;
            }
            return false;

        // &, ^, |, /, %`
        case '&':
        case '^':
        case '|':
        case '/':
        case '%':
        case '`':
            advance(lexer);
            return true;

        // !, !=, !~
        case '!':
            advance(lexer);
            if (lexer->lookahead == '=' || lexer->lookahead == '~') {
                advance(lexer);
            }
            return true;

        // *, **
        case '*':
            advance(lexer);
            if (lexer->lookahead == '*') {
                advance(lexer);
            }
            return true;

        // [], []=
        case '[':
            advance(lexer);
            if (lexer->lookahead == ']') {
                advance(lexer);
            } else {
                return false;
            }
            if (lexer->lookahead == '=') {
                advance(lexer);
            }
            return true;

        default:
            return false;
    }
}

static inline bool is_iden_char(char c) {
    return memchr(&NON_IDENTIFIER_CHARS, c, sizeof(NON_IDENTIFIER_CHARS)) == NULL;
}

static inline bool scan_symbol_identifier(TSLexer *lexer) {
    if (lexer->lookahead == '@') {
        advance(lexer);
        if (lexer->lookahead == '@') {
            advance(lexer);
        }
    } else if (lexer->lookahead == '$') {
        advance(lexer);
    }

    if (is_iden_char((char)lexer->lookahead)) {
        advance(lexer);
    } else if (!scan_operator(lexer)) {
        return false;
    }

    while (is_iden_char((char)lexer->lookahead)) {
        advance(lexer);
    }

    if (lexer->lookahead == '?' || lexer->lookahead == '!') {
        advance(lexer);
    }

    if (lexer->lookahead == '=') {
        lexer->mark_end(lexer);
        advance(lexer);
        if (lexer->lookahead != '>') {
            lexer->mark_end(lexer);
        }
    }

    return true;
}

static inline bool scan_open_delimiter(Scanner *scanner, TSLexer *lexer, Literal *literal, const bool *valid_symbols) {
    switch (lexer->lookahead) {
        case '"':
            literal->type = STRING_START;
            literal->open_delimiter = literal->close_delimiter = lexer->lookahead;
            literal->allows_interpolation = true;
            advance(lexer);
            return true;

        case '\'':
            literal->type = STRING_START;
            literal->open_delimiter = literal->close_delimiter = lexer->lookahead;
            literal->allows_interpolation = false;
            advance(lexer);
            return true;

        case '`':
            if (!valid_symbols[SUBSHELL_START]) {
                return false;
            }
            literal->type = SUBSHELL_START;
            literal->open_delimiter = literal->close_delimiter = lexer->lookahead;
            literal->allows_interpolation = true;
            advance(lexer);
            return true;

        case '/':
            if (!valid_symbols[REGEX_START]) {
                return false;
            }
            literal->type = REGEX_START;
            literal->open_delimiter = literal->close_delimiter = lexer->lookahead;
            literal->allows_interpolation = true;
            advance(lexer);
            if (valid_symbols[FORWARD_SLASH]) {
                if (!scanner->has_leading_whitespace) {
                    return false;
                }
                if (lexer->lookahead == ' ' || lexer->lookahead == '\t' || lexer->lookahead == '\n' ||
                    lexer->lookahead == '\r') {
                    return false;
                }
                if (lexer->lookahead == '=') {
                    return false;
                }
            }
            return true;

        case '%':
            advance(lexer);

            switch (lexer->lookahead) {
                case 's':
                    if (!valid_symbols[SIMPLE_SYMBOL]) {
                        return false;
                    }
                    literal->type = SYMBOL_START;
                    literal->allows_interpolation = false;
                    advance(lexer);
                    break;

                case 'r':
                    if (!valid_symbols[REGEX_START]) {
                        return false;
                    }
                    literal->type = REGEX_START;
                    literal->allows_interpolation = true;
                    advance(lexer);
                    break;

                case 'x':
                    if (!valid_symbols[SUBSHELL_START]) {
                        return false;
                    }
                    literal->type = SUBSHELL_START;
                    literal->allows_interpolation = true;
                    advance(lexer);
                    break;

                case 'q':
                    if (!valid_symbols[STRING_START]) {
                        return false;
                    }
                    literal->type = STRING_START;
                    literal->allows_interpolation = false;
                    advance(lexer);
                    break;

                case 'Q':
                    if (!valid_symbols[STRING_START]) {
                        return false;
                    }
                    literal->type = STRING_START;
                    literal->allows_interpolation = true;
                    advance(lexer);
                    break;

                case 'w':
                    if (!valid_symbols[STRING_ARRAY_START]) {
                        return false;
                    }
                    literal->type = STRING_ARRAY_START;
                    literal->allows_interpolation = false;
                    advance(lexer);
                    break;

                case 'i':
                    if (!valid_symbols[SYMBOL_ARRAY_START]) {
                        return false;
                    }
                    literal->type = SYMBOL_ARRAY_START;
                    literal->allows_interpolation = false;
                    advance(lexer);
                    break;

                case 'W':
                    if (!valid_symbols[STRING_ARRAY_START]) {
                        return false;
                    }
                    literal->type = STRING_ARRAY_START;
                    literal->allows_interpolation = true;
                    advance(lexer);
                    break;

                case 'I':
                    if (!valid_symbols[SYMBOL_ARRAY_START]) {
                        return false;
                    }
                    literal->type = SYMBOL_ARRAY_START;
                    literal->allows_interpolation = true;
                    advance(lexer);
                    break;

                default:
                    if (!valid_symbols[STRING_START]) {
                        return false;
                    }
                    literal->type = STRING_START;
                    literal->allows_interpolation = true;
                    break;
            }

            switch (lexer->lookahead) {
                case '(':
                    literal->open_delimiter = '(';
                    literal->close_delimiter = ')';
                    break;

                case '[':
                    literal->open_delimiter = '[';
                    literal->close_delimiter = ']';
                    break;

                case '{':
                    literal->open_delimiter = '{';
                    literal->close_delimiter = '}';
                    break;

                case '<':
                    literal->open_delimiter = '<';
                    literal->close_delimiter = '>';
                    break;

                case '\r':
                case '\n':
                case ' ':
                case '\t':
                    // If the `/` operator is valid, then so is the `%` operator, which means
                    // that a `%` followed by whitespace should be considered an operator,
                    // not a percent string.
                    if (valid_symbols[FORWARD_SLASH]) {
                        return false;
                    }
                    break;

                case '|':
                case '!':
                case '#':
                case '/':
                case '\\':
                case '@':
                case '$':
                case '%':
                case '^':
                case '&':
                case '*':
                case ')':
                case ']':
                case '}':
                case '>':
                // TODO: Implement %= as external rule and re-enable = as a valid
                // unbalanced delimiter. That will be necessary due to ambiguity
                // between &= assignment operator and %=...= as string
                // content delimiter.
                // case '=':
                case '+':
                case '-':
                case '~':
                case '`':
                case ',':
                case '.':
                case '?':
                case ':':
                case ';':
                case '_':
                case '"':
                case '\'':
                    literal->open_delimiter = lexer->lookahead;
                    literal->close_delimiter = lexer->lookahead;
                    break;
                default:
                    return false;
            }

            advance(lexer);
            return true;

        default:
            return false;
    }
}

// Encode a non-ASCII code point. ASCII stays one byte per character.
static inline size_t encode_heredoc_character(uint32_t character, uint8_t bytes[4]) {
    if (character <= 0x7ff) {
        bytes[0] = 0xc0 | (character >> 6);
        bytes[1] = 0x80 | (character & 0x3f);
        return 2;
    }
    if (character <= 0xffff) {
        bytes[0] = 0xe0 | (character >> 12);
        bytes[1] = 0x80 | ((character >> 6) & 0x3f);
        bytes[2] = 0x80 | (character & 0x3f);
        return 3;
    }
    bytes[0] = 0xf0 | (character >> 18);
    bytes[1] = 0x80 | ((character >> 12) & 0x3f);
    bytes[2] = 0x80 | ((character >> 6) & 0x3f);
    bytes[3] = 0x80 | (character & 0x3f);
    return 4;
}

static inline void append_heredoc_character(HeredocWord *word, uint32_t character) {
    if (character <= 0x7f) {
        array_push(word, character);
    } else {
        uint8_t bytes[4];
        size_t length = encode_heredoc_character(character, bytes);
        array_extend(word, length, bytes);
    }
}

// Return the number of marker bytes matched by one lookahead character.
static inline size_t match_heredoc_character(const HeredocWord *word, size_t position, uint32_t character) {
    const uint8_t *suffix = word->contents + position;
    if (character <= 0x7f) {
        return *suffix == character;
    }
    uint8_t bytes[4];
    size_t length = encode_heredoc_character(character, bytes);
    return length <= word->size - position && memcmp(suffix, bytes, length) == 0 ? length : 0;
}

static inline bool heredoc_indent_char(int32_t c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\v' || c == '\f';
}

// With the full word still available, look ahead once past the marked
// opener. Tree-sitter records the lookahead on that token, so edits to
// the inspected text invalidate the saved span. Count every character,
// including failed candidates, and cap the work even for very long words.
static inline void verify_oversized_heredoc(TSLexer *lexer, Heredoc *heredoc) {
    const HeredocWord *word = &heredoc->word;
    bool unicode = false;
    for (uint32_t i = 0; i < word->size; i++) {
        if (word->contents[i] == '\n' || word->contents[i] == '\r') return;
        if (word->contents[i] >= 0x80) unicode = true;
    }
    if (!unicode || !at_line_ending(lexer)) return;

    lexer->mark_end(lexer);
    const uint32_t limit = 1u << 20;
    uint32_t budget = word->size > limit / 16 ? limit : word->size * 16;
    uint32_t offset = 0;
    if (lexer->lookahead == '\r') {
        advance(lexer);
        offset++;
    }
    while (lexer->lookahead == '\n' && offset < budget) {
        advance(lexer);
        offset++;
        uint32_t start = offset;
        size_t pos = 0;
        bool candidate = true;
        bool crlf = false;
        while (offset < budget && !lexer->eof(lexer) && lexer->lookahead != '\n') {
            int32_t c = lexer->lookahead;
            if (heredoc->allows_interpolation && (c == '#' || c == '\\')) return;
            advance(lexer);
            offset++;
            if (c == '\r' && lexer->lookahead == '\n') {
                crlf = true;
                break;
            }
            if (heredoc->indent && offset == start + 1 && heredoc_indent_char(c)) {
                start++;
                continue;
            }
            if (candidate) {
                size_t matched = pos < word->size ? match_heredoc_character(word, pos, c) : 0;
                candidate = matched != 0;
                pos += matched;
            }
        }
        if (candidate && pos == word->size && (lexer->lookahead == '\n' || lexer->eof(lexer))) {
            heredoc->verified.body = start;
            heredoc->verified.marker = offset - start - crlf;
            return;
        }
    }
}

static inline bool scan_heredoc_word(TSLexer *lexer, Heredoc *heredoc, bool standalone) {
    HeredocWord word = array_new();
    int32_t quote = 0;

    switch (lexer->lookahead) {
        case '\'':
        case '"':
        case '`':
            quote = lexer->lookahead;
            advance(lexer);
            while (lexer->lookahead != quote && !lexer->eof(lexer)) {
                append_heredoc_character(&word, lexer->lookahead);
                advance(lexer);
            }
            if (lexer->lookahead == quote) {
                advance(lexer);
            } else if (word.size == 0) {
                return false;
            }
            break;

        default:
            if (iswalnum(lexer->lookahead) || lexer->lookahead == '_') {
                append_heredoc_character(&word, lexer->lookahead);
                advance(lexer);
                while (iswalnum(lexer->lookahead) || lexer->lookahead == '_') {
                    append_heredoc_character(&word, lexer->lookahead);
                    advance(lexer);
                }
            }
            break;
    }

    heredoc->word = word;
    heredoc->allows_interpolation = quote != '\'';
    // Only the two counts precede a standalone word's header.
    if (quote && standalone && !heredoc_word_fits(2, word.size)) {
        verify_oversized_heredoc(lexer, heredoc);
    }
    return quote != 0 || word.size > 0;
}

static inline bool scan_short_interpolation(TSLexer *lexer, const bool has_content, const TSSymbol content_symbol) {
    char start = (char)lexer->lookahead;
    if (start == '@' || start == '$') {
        if (has_content) {
            lexer->result_symbol = content_symbol;
            return true;
        }
        lexer->mark_end(lexer);
        advance(lexer);
        bool is_short_interpolation = false;
        if (start == '$') {
            if (strchr("!@&`'+~=/\\,;.<>*$?:\"", lexer->lookahead) != NULL) {
                is_short_interpolation = true;
            } else {
                if (lexer->lookahead == '-') {
                    advance(lexer);
                    is_short_interpolation = iswalpha(lexer->lookahead) || lexer->lookahead == '_';
                } else {
                    is_short_interpolation = iswalnum(lexer->lookahead) || lexer->lookahead == '_';
                }
            }
        }
        if (start == '@') {
            if (lexer->lookahead == '@') {
                advance(lexer);
            }
            is_short_interpolation = is_iden_char((char)lexer->lookahead) && !iswdigit(lexer->lookahead);
        }

        if (is_short_interpolation) {
            lexer->result_symbol = SHORT_INTERPOLATION;
            return true;
        }
    }
    return false;
}

typedef enum {
    HEREDOC_ESCAPE_NONE,
    HEREDOC_ESCAPE_SLASH,
    HEREDOC_ESCAPE_HYPHEN,
    HEREDOC_ESCAPE_OPERAND,
} HeredocEscape;

static inline HeredocEscape heredoc_escape_prefix(HeredocEscape escape, int32_t character) {
    switch (escape) {
        case HEREDOC_ESCAPE_NONE:
            return HEREDOC_ESCAPE_NONE;
        case HEREDOC_ESCAPE_OPERAND:
            return character == '\\' ? HEREDOC_ESCAPE_SLASH : HEREDOC_ESCAPE_NONE;
        case HEREDOC_ESCAPE_SLASH:
            if (character == 'c') return HEREDOC_ESCAPE_OPERAND;
            if (character == 'C' || character == 'M') return HEREDOC_ESCAPE_HYPHEN;
            return HEREDOC_ESCAPE_NONE;
        case HEREDOC_ESCAPE_HYPHEN:
            return character == '-' ? HEREDOC_ESCAPE_OPERAND : HEREDOC_ESCAPE_NONE;
    }
    return HEREDOC_ESCAPE_NONE;
}

static inline void start_heredoc_line(Heredoc *heredoc, TSLexer *lexer, bool restart) {
    int32_t first = lexer->lookahead;
    bool squiggly = heredoc->indent == HEREDOC_SQUIGGLY || heredoc->indent == HEREDOC_PENDING_INDENT;
    if (squiggly) {
        while (lexer->lookahead == ' ' || lexer->lookahead == '\t') advance(lexer);
    }
    // A bare CR counts as text. Only the CR of a CRLF line ending is blank.
    if (heredoc->indent && lexer->lookahead == '\r') advance(lexer);
    bool empty_crlf = first == '\r' && lexer->lookahead == '\n';

    // MRI accumulates spaces and tabs until the first nonblank character,
    // even across blank lines. Only zero versus positive indentation matters.
    if (squiggly) {
        if (first == ' ' || first == '\t') heredoc->indent = HEREDOC_PENDING_INDENT;
        if (lexer->lookahead != '\n') {
            heredoc->indent = heredoc->indent == HEREDOC_PENDING_INDENT ? HEREDOC_SQUIGGLY : HEREDOC_ZERO_INDENT;
        }
    }
    // MRI checks for interpolation on entry, even when the initial '#' is
    // literal. At a restart its initial read of CRLF advances past both bytes.
    if (heredoc->state == HEREDOC_NEW_BODY) {
        heredoc->state = first == '#' || (restart && empty_crlf) ? HEREDOC_RESUMED : HEREDOC_IN_LITERAL;
    }
}

static inline void scan_heredoc_indentation(TSLexer *lexer) {
    while (heredoc_indent_char(lexer->lookahead)) {
        advance(lexer);
    }
}

static inline bool scan_complete_heredoc_word(const HeredocWord *word, TSLexer *lexer, size_t pos) {
    while (pos < word->size) {
        size_t matched = match_heredoc_character(word, pos, lexer->lookahead);
        if (matched == 0) return false;
        pos += matched;
        advance(lexer);
    }
    if (lexer->lookahead == '\r') {
        advance(lexer);
        return lexer->lookahead == '\n';
    }
    return lexer->lookahead == '\n' || lexer->eof(lexer);
}

static inline bool heredoc_interpolation_word(const HeredocWord *word) {
    if (word->size < 2 || word->contents[0] != '#') return false;
    uint8_t prefix = word->contents[1];
    return prefix == '{' || prefix == '@' || prefix == '$';
}

static inline bool scan_heredoc_continuation(Heredoc *heredoc, TSLexer *lexer, bool control_escape) {
    if (lexer->lookahead == '\r') advance(lexer);
    if (lexer->lookahead != '\n') return false;
    advance(lexer);
    lexer->mark_end(lexer);
    lexer->result_symbol = HEREDOC_CONTENT;

    // An escaped newline in an indented heredoc starts a new literal
    // segment. Once the common indent is zero, <<~ continues like <<-.
    // A control or meta escape consumes its operand without this restart.
    if (heredoc->indent && !control_escape) {
        if (heredoc->indent == HEREDOC_ZERO_INDENT) heredoc->indent = HEREDOC_DASH;
        heredoc->state = HEREDOC_NEW_BODY;
        start_heredoc_line(heredoc, lexer, true);
        return true;
    }

    // MRI can check the end word at an interpolation introducer while
    // scanning literal text, but not when resuming after interpolation.
    if (heredoc->state == HEREDOC_IN_LITERAL && lexer->lookahead == '#' &&
        (heredoc->indent == HEREDOC_PLAIN || heredoc->indent == HEREDOC_DASH) &&
        heredoc_interpolation_word(&heredoc->word) &&
        scan_complete_heredoc_word(&heredoc->word, lexer, 0)) {
        heredoc->state = HEREDOC_AT_END_WORD;
    }
    return true;
}

static inline bool scan_heredoc_content(Scanner *scanner, TSLexer *lexer, const bool *valid_symbols) {
    uint32_t index = first_started_heredoc(scanner);
    if (index == scanner->open_heredocs.size) index = 0;
    Heredoc *heredoc = array_get(&scanner->open_heredocs, index);
    if (heredoc->verified.marker) {
        bool end = heredoc->state == HEREDOC_AT_END_WORD;
        uint32_t remaining = end ? heredoc->verified.marker : heredoc->verified.body;
        if (end || (heredoc->state == HEREDOC_NEW_BODY && at_line_ending(lexer))) {
            while (remaining && !lexer->eof(lexer) && !(end && at_line_ending(lexer))) {
                advance(lexer);
                remaining--;
            }
            if (!remaining && !end) {
                heredoc->state = HEREDOC_AT_END_WORD;
                lexer->result_symbol = HEREDOC_CONTENT;
                return true;
            }
            if (!remaining && end) {
                lexer->mark_end(lexer);
                bool cr = lexer->lookahead == '\r';
                if (cr) advance(lexer);
                if (lexer->lookahead == '\n' || (!cr && lexer->eof(lexer))) {
                    array_erase(&scanner->open_heredocs, index);
                    lexer->result_symbol = HEREDOC_BODY_END;
                    return true;
                }
            }
        }
        // Unexpected parser recovery: keep the remaining body opaque.
        heredoc->verified = (HeredocSpan){0};
    }
    bool can_start_child = index > 0 && valid_symbols[HEREDOC_BODY_START];
    size_t position_in_word = 0;
    // Body tokens can resume after an escape or interpolation in the middle of a line.
    bool look_for_heredoc_end = !can_start_child && heredoc->state == HEREDOC_AT_END_WORD;
    bool has_content = false;

    if (index == 0 && at_line_ending(lexer) &&
        (heredoc->state == HEREDOC_CONTINUED_AFTER_CHILD || heredoc->state == HEREDOC_ESCAPED_AFTER_CHILD)) {
        bool control_escape = heredoc->state == HEREDOC_ESCAPED_AFTER_CHILD;
        heredoc->state = HEREDOC_RESUMED;
        // The last child's terminator substitutes for the escaped newline
        // on its opener line. Resume without testing the next line as a
        // fresh parent terminator.
        if (scan_heredoc_continuation(heredoc, lexer, control_escape)) return true;
    }

    for (;;) {
        if (can_start_child && at_line_ending(lexer)) {
            if (scan_pending_heredoc_line(scanner, lexer, HEREDOC_CONTENT, has_content)) return true;
            has_content = true;
            lexer->mark_end(lexer);
            continue;
        }

        // An empty word matches only at the start of a candidate end line,
        // never on the opener's newline or just after an interpolation.
        if (look_for_heredoc_end && !heredoc->unmatchable && position_in_word == heredoc->word.size) {
            if (!has_content) {
                lexer->mark_end(lexer);
            }
            bool line_ends = lexer->lookahead == '\n' || lexer->eof(lexer);
            if (lexer->lookahead == '\r') {
                advance(lexer);
                line_ends = lexer->lookahead == '\n';
                if (!line_ends) {
                    has_content = true;
                    lexer->mark_end(lexer);
                }
            }
            if (line_ends) {
                if (has_content) {
                    heredoc->state = HEREDOC_AT_END_WORD;
                    lexer->result_symbol = HEREDOC_CONTENT;
                } else {
                    if (index + 1 < scanner->open_heredocs.size) {
                        Heredoc *next = array_get(&scanner->open_heredocs, index + 1);
                        if (next->state == HEREDOC_EXPRESSION_CONTINUED_AFTER_CHILD) {
                            // Carry the escaped newline through to the last
                            // child. The expression can then resume without a
                            // line-break token between its operands.
                            next->state = HEREDOC_RESUMED;
                            if (lexer->lookahead == '\n') {
                                advance(lexer);
                                lexer->mark_end(lexer);
                            }
                        }
                    }
                    array_delete(&heredoc->word);
                    array_erase(&scanner->open_heredocs, index);
                    lexer->result_symbol = HEREDOC_BODY_END;
                }
                return true;
            }
            has_content = true;
            position_in_word = 0;
            // Anything after the word keeps this line in the body.
            look_for_heredoc_end = false;
        }

        if (lexer->eof(lexer)) {
            lexer->mark_end(lexer);
            if (has_content) {
                lexer->result_symbol = HEREDOC_CONTENT;
            } else {
                array_delete(&heredoc->word);
                array_erase(&scanner->open_heredocs, index);
                lexer->result_symbol = HEREDOC_BODY_END;
            }
            return true;
        }

        size_t matched = look_for_heredoc_end && position_in_word < heredoc->word.size
            ? match_heredoc_character(&heredoc->word, position_in_word, lexer->lookahead)
            : 0;
        if (matched > 0) {
            // A failed match must leave the entire escape or interpolation
            // for the next token. The last mark is before the candidate word.
            if (has_content && heredoc->allows_interpolation &&
                (lexer->lookahead == '\\' || lexer->lookahead == '#')) {
                if (scan_complete_heredoc_word(&heredoc->word, lexer, position_in_word)) {
                    heredoc->state = HEREDOC_AT_END_WORD;
                }
                lexer->result_symbol = HEREDOC_CONTENT;
                return true;
            }
            advance(lexer);
            position_in_word += matched;
        } else {
            position_in_word = 0;
            look_for_heredoc_end = false;

            if (heredoc->allows_interpolation && lexer->lookahead == '\\') {
                if (can_start_child && has_content) {
                    lexer->result_symbol = HEREDOC_CONTENT;
                    return true;
                }
                HeredocEscape prefix = HEREDOC_ESCAPE_SLASH;
                advance(lexer);
                bool control_escape = false;
                for (;;) {
                    HeredocEscape next = heredoc_escape_prefix(prefix, lexer->lookahead);
                    if (next == HEREDOC_ESCAPE_NONE) break;
                    control_escape = true;
                    prefix = next;
                    advance(lexer);
                }
                if (prefix == HEREDOC_ESCAPE_SLASH || prefix == HEREDOC_ESCAPE_OPERAND) {
                    if (can_start_child) {
                        if (at_line_ending(lexer) &&
                            scan_pending_heredoc_line(scanner, lexer, HEREDOC_CONTENT, true)) {
                            heredoc->state = control_escape ? HEREDOC_ESCAPED_AFTER_CHILD : HEREDOC_CONTINUED_AFTER_CHILD;
                            return true;
                        }
                    } else if (scan_heredoc_continuation(heredoc, lexer, control_escape)) {
                        return true;
                    }
                }
                if (has_content) {
                    lexer->result_symbol = HEREDOC_CONTENT;
                    return true;
                }
                return false;
            }

            if (heredoc->allows_interpolation && lexer->lookahead == '#') {
                lexer->mark_end(lexer);
                advance(lexer);
                // Persist the first interpolation across later escapes and
                // literal lines, even if the preceding token was an escape.
                bool save_state = heredoc->state == HEREDOC_IN_LITERAL &&
                                  heredoc_interpolation_word(&heredoc->word);
                if (lexer->lookahead == '{') {
                    heredoc->state = HEREDOC_RESUMED;
                    if (has_content || save_state) {
                        lexer->result_symbol = HEREDOC_CONTENT;
                        return true;
                    }
                    return false;
                }
                if (scan_short_interpolation(lexer, has_content || save_state, HEREDOC_CONTENT)) {
                    heredoc->state = HEREDOC_RESUMED;
                    return true;
                }
                // A literal '#' can be the only content between two interpolations.
                has_content = true;
                lexer->mark_end(lexer);
            } else if (lexer->lookahead == '\n') {
                advance(lexer);
                has_content = true;
                start_heredoc_line(heredoc, lexer, false);
                // Leading whitespace can be part of a plain quoted marker.
                if (heredoc->indent) scan_heredoc_indentation(lexer);
                look_for_heredoc_end = true;
                lexer->mark_end(lexer);
            } else {
                has_content = true;
                advance(lexer);
                lexer->mark_end(lexer);
            }
        }
    }
}

static inline bool scan_literal_content(Scanner *scanner, TSLexer *lexer, const bool *valid_symbols) {
    Literal *literal = array_back(&scanner->literal_stack);
    bool has_content = false;
    bool stop_on_space = literal->type == SYMBOL_ARRAY_START || literal->type == STRING_ARRAY_START;
    bool can_start_child = valid_symbols[HEREDOC_BODY_START] &&
                           scanner->open_heredocs.size > 0 &&
                           scanner->open_heredocs.contents[0].state == HEREDOC_PENDING &&
                           first_started_heredoc(scanner) < scanner->open_heredocs.size;

    for (;;) {
        if (can_start_child && at_line_ending(lexer)) {
            if (scan_pending_heredoc_line(scanner, lexer, STRING_CONTENT, has_content)) return true;
            has_content = true;
            continue;
        }
        if (stop_on_space && iswspace(lexer->lookahead)) {
            if (has_content) {
                lexer->mark_end(lexer);
                lexer->result_symbol = STRING_CONTENT;
                return true;
            }
            return false;
        }
        if (lexer->lookahead == literal->close_delimiter) {
            lexer->mark_end(lexer);
            if (literal->nesting_depth == 1) {
                if (has_content) {
                    lexer->result_symbol = STRING_CONTENT;
                } else {
                    advance(lexer);
                    if (literal->type == REGEX_START) {
                        while (iswlower(lexer->lookahead)) {
                            advance(lexer);
                        }
                    }
                    array_pop(&scanner->literal_stack);
                    lexer->result_symbol = STRING_END;
                    lexer->mark_end(lexer);
                }
                return true;
            }
            literal->nesting_depth--;
            advance(lexer);

        } else if (lexer->lookahead == literal->open_delimiter) {
            literal->nesting_depth++;
            advance(lexer);
        } else if (literal->allows_interpolation && lexer->lookahead == '#') {
            lexer->mark_end(lexer);
            advance(lexer);
            if (lexer->lookahead == '{') {
                if (has_content) {
                    lexer->result_symbol = STRING_CONTENT;
                    return true;
                }
                return false;
            }
            if (scan_short_interpolation(lexer, has_content, STRING_CONTENT)) {
                return true;
            }
        } else if (lexer->lookahead == '\\') {
            if (literal->allows_interpolation) {
                if (has_content) {
                    lexer->mark_end(lexer);
                    lexer->result_symbol = STRING_CONTENT;
                    return true;
                }
                if (can_start_child) {
                    advance(lexer);
                    return at_line_ending(lexer) && scan_pending_heredoc_line(scanner, lexer, STRING_CONTENT, true);
                }
                return false;
            }
            advance(lexer);
            if (can_start_child && at_line_ending(lexer)) {
                if (scan_pending_heredoc_line(scanner, lexer, STRING_CONTENT, true)) return true;
            } else {
                advance(lexer);
            }

        } else if (lexer->eof(lexer)) {
            advance(lexer);
            lexer->mark_end(lexer);
            return false;
        } else {
            advance(lexer);
        }

        has_content = true;
    }
}

static inline bool scan(Scanner *scanner, TSLexer *lexer, const bool *valid_symbols) {
    scanner->has_leading_whitespace = false;

    // Contents of literals, which match any character except for some close delimiter
    if (!valid_symbols[STRING_START]) {
        if ((valid_symbols[STRING_CONTENT] || valid_symbols[STRING_END]) && scanner->literal_stack.size > 0) {
            return scan_literal_content(scanner, lexer, valid_symbols);
        }
        if ((valid_symbols[HEREDOC_CONTENT] || valid_symbols[HEREDOC_BODY_END]) && scanner->open_heredocs.size > 0) {
            return scan_heredoc_content(scanner, lexer, valid_symbols);
        }
    }

    // A verified span is relative to the newline immediately after the
    // opener. Discard it if recovery takes a different token path.
    if (scanner->open_heredocs.size && scanner->open_heredocs.contents[0].verified.marker) {
        Heredoc *heredoc = &scanner->open_heredocs.contents[0];
        if (heredoc->state != HEREDOC_PENDING || !valid_symbols[HEREDOC_BODY_START] || !at_line_ending(lexer)) {
            heredoc->verified = (HeredocSpan){0};
        }
    }

    // Whitespace
    lexer->result_symbol = NONE;
    if (!scan_whitespace(scanner, lexer, valid_symbols)) {
        return false;
    }
    if (lexer->result_symbol != NONE) {
        return true;
    }

    switch (lexer->lookahead) {
        case '&':
            if (valid_symbols[BLOCK_AMPERSAND]) {
                advance(lexer);
                if (lexer->lookahead != '&' && lexer->lookahead != '.' && lexer->lookahead != '=' &&
                    !iswspace(lexer->lookahead)) {
                    lexer->result_symbol = BLOCK_AMPERSAND;
                    return true;
                }
                return false;
            }
            break;

        case '<':
            if (valid_symbols[SINGLETON_CLASS_LEFT_ANGLE_LEFT_ANGLE]) {
                advance(lexer);
                if (lexer->lookahead == '<') {
                    advance(lexer);
                    lexer->result_symbol = SINGLETON_CLASS_LEFT_ANGLE_LEFT_ANGLE;
                    return true;
                }
                return false;
            }
            break;

        case '*':
            if (valid_symbols[SPLAT_STAR] || valid_symbols[BINARY_STAR] || valid_symbols[HASH_SPLAT_STAR_STAR] ||
                valid_symbols[BINARY_STAR_STAR]) {
                advance(lexer);
                if (lexer->lookahead == '=') {
                    return false;
                }
                if (lexer->lookahead == '*') {
                    if (valid_symbols[HASH_SPLAT_STAR_STAR] || valid_symbols[BINARY_STAR_STAR]) {
                        advance(lexer);
                        if (lexer->lookahead == '=') {
                            return false;
                        }
                        if (valid_symbols[BINARY_STAR_STAR] && !scanner->has_leading_whitespace) {
                            lexer->result_symbol = BINARY_STAR_STAR;
                            return true;
                        }
                        if (valid_symbols[HASH_SPLAT_STAR_STAR] && !iswspace(lexer->lookahead)) {
                            lexer->result_symbol = HASH_SPLAT_STAR_STAR;
                            return true;
                        }
                        if (valid_symbols[BINARY_STAR_STAR]) {
                            lexer->result_symbol = BINARY_STAR_STAR;
                            return true;
                        }
                        if (valid_symbols[HASH_SPLAT_STAR_STAR]) {
                            lexer->result_symbol = HASH_SPLAT_STAR_STAR;
                            return true;
                        }
                        return false;
                    }
                    return false;
                }
                if (valid_symbols[BINARY_STAR] && !scanner->has_leading_whitespace) {
                    lexer->result_symbol = BINARY_STAR;
                    return true;
                }
                if (valid_symbols[SPLAT_STAR] && !iswspace(lexer->lookahead)) {
                    lexer->result_symbol = SPLAT_STAR;
                    return true;
                }
                if (valid_symbols[BINARY_STAR]) {
                    lexer->result_symbol = BINARY_STAR;
                    return true;
                }
                if (valid_symbols[SPLAT_STAR]) {
                    lexer->result_symbol = SPLAT_STAR;
                    return true;
                }
                return false;
            }
            break;

        case '-':
            if (valid_symbols[UNARY_MINUS] || valid_symbols[UNARY_MINUS_NUM] || valid_symbols[BINARY_MINUS]) {
                advance(lexer);
                if (lexer->lookahead != '=' && lexer->lookahead != '>') {
                    if (valid_symbols[UNARY_MINUS_NUM] &&
                        (!valid_symbols[BINARY_STAR] || scanner->has_leading_whitespace) &&
                        iswdigit(lexer->lookahead)) {
                        lexer->result_symbol = UNARY_MINUS_NUM;
                        return true;
                    }
                    if (valid_symbols[UNARY_MINUS] && scanner->has_leading_whitespace && !iswspace(lexer->lookahead)) {
                        lexer->result_symbol = UNARY_MINUS;
                    } else if (valid_symbols[BINARY_MINUS]) {
                        lexer->result_symbol = BINARY_MINUS;
                    } else {
                        lexer->result_symbol = UNARY_MINUS;
                    }
                    return true;
                }
                return false;
            }
            break;

        case ':':
            if (valid_symbols[SYMBOL_START]) {
                Literal literal = {0};
                literal.type = SYMBOL_START;
                literal.nesting_depth = 1;
                advance(lexer);

                switch (lexer->lookahead) {
                    case '"':
                        advance(lexer);
                        literal.open_delimiter = '"';
                        literal.close_delimiter = '"';
                        literal.allows_interpolation = true;
                        array_push(&scanner->literal_stack, literal);
                        lexer->result_symbol = SYMBOL_START;
                        return true;

                    case '\'':
                        advance(lexer);
                        literal.open_delimiter = '\'';
                        literal.close_delimiter = '\'';
                        literal.allows_interpolation = false;
                        array_push(&scanner->literal_stack, literal);
                        lexer->result_symbol = SYMBOL_START;
                        return true;

                    default:
                        if (scan_symbol_identifier(lexer)) {
                            lexer->result_symbol = SIMPLE_SYMBOL;
                            return true;
                        }
                }

                return false;
            }
            break;

        case '[':
            // Treat a square bracket as an element reference if either:
            // * the bracket is not preceded by any whitespace
            // * an arbitrary expression is not valid at the current position.
            if (valid_symbols[ELEMENT_REFERENCE_BRACKET] &&
                (!scanner->has_leading_whitespace || !valid_symbols[STRING_START])) {
                advance(lexer);
                lexer->result_symbol = ELEMENT_REFERENCE_BRACKET;
                return true;
            }
            break;

        default:
            break;
    }

    // Open delimiters for literals
    if (((valid_symbols[HASH_KEY_SYMBOL] || valid_symbols[IDENTIFIER_SUFFIX]) &&
         (iswalpha(lexer->lookahead) || lexer->lookahead == '_')) ||
        (valid_symbols[CONSTANT_SUFFIX] && iswupper(lexer->lookahead))) {
        TokenType validIdentifierSymbol = iswupper(lexer->lookahead) ? CONSTANT_SUFFIX : IDENTIFIER_SUFFIX;
        while (iswalnum(lexer->lookahead) || lexer->lookahead == '_') {
            advance(lexer);
        }

        if (valid_symbols[HASH_KEY_SYMBOL] && lexer->lookahead == ':') {
            lexer->mark_end(lexer);
            advance(lexer);
            if (lexer->lookahead != ':') {
                lexer->result_symbol = HASH_KEY_SYMBOL;
                return true;
            }
        } else if (valid_symbols[validIdentifierSymbol] && lexer->lookahead == '!') {
            advance(lexer);
            if (lexer->lookahead != '=') {
                lexer->result_symbol = validIdentifierSymbol;
                return true;
            }
        }

        return false;
    }

    // Open delimiters for literals
    if (valid_symbols[STRING_START]) {
        Literal literal = {0};
        literal.nesting_depth = 1;

        if (lexer->lookahead == '<') {
            advance(lexer);
            if (lexer->lookahead != '<') {
                return false;
            }
            advance(lexer);

            Heredoc heredoc = {0};
            if (lexer->lookahead == '-' || lexer->lookahead == '~') {
                heredoc.indent = lexer->lookahead == '-' ? HEREDOC_DASH : HEREDOC_SQUIGGLY;
                advance(lexer);
            }

            bool standalone = !valid_symbols[BINARY_STAR] && !scanner->literal_stack.size && !scanner->open_heredocs.size;
            if (!scan_heredoc_word(lexer, &heredoc, standalone)) {
                return false;
            }
            // Where a binary operator is valid, the scanner cannot tell
            // a local append (out <<"") from a command argument (puts <<"").
            // Preserve the binary reading for ambiguous empty strings.
            if (heredoc.word.size == 0 && valid_symbols[BINARY_STAR]) return false;
            array_insert(&scanner->open_heredocs, first_started_heredoc(scanner), heredoc);
            lexer->result_symbol = HEREDOC_START;
            return true;
        }

        if (scan_open_delimiter(scanner, lexer, &literal, valid_symbols)) {
            array_push(&scanner->literal_stack, literal);
            lexer->result_symbol = literal.type;
            return true;
        }
        return false;
    }

    return false;
}

void *tree_sitter_ruby_external_scanner_create() {
    Scanner *scanner = (Scanner *)ts_calloc(1, sizeof(Scanner));
    return scanner;
}

bool tree_sitter_ruby_external_scanner_scan(void *payload, TSLexer *lexer, const bool *valid_symbols) {
    Scanner *scanner = (Scanner *)payload;
    return scan(scanner, lexer, valid_symbols);
}

unsigned tree_sitter_ruby_external_scanner_serialize(void *payload, char *buffer) {
    Scanner *scanner = (Scanner *)payload;
    return serialize(scanner, buffer);
}

void tree_sitter_ruby_external_scanner_deserialize(void *payload, const char *buffer, unsigned length) {
    Scanner *scanner = (Scanner *)payload;
    deserialize(scanner, buffer, length);
}

void tree_sitter_ruby_external_scanner_destroy(void *payload) {
    Scanner *scanner = (Scanner *)payload;
    for (uint32_t i = 0; i < scanner->open_heredocs.size; i++) {
        array_delete(&array_get(&scanner->open_heredocs, i)->word);
    }
    array_delete(&scanner->open_heredocs);
    array_delete(&scanner->literal_stack);
    ts_free(scanner);
}
