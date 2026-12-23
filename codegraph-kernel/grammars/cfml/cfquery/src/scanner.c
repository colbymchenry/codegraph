#include "../../common/scanner.h"

void *tree_sitter_cfquery_external_scanner_create() {
    Scanner *scanner = (Scanner *)ts_calloc(1, sizeof(Scanner));
    return scanner;
}

bool tree_sitter_cfquery_external_scanner_scan(void *payload, TSLexer *lexer, const bool *valid_symbols) {
    if (!external_scanner_scan(payload, lexer, valid_symbols, CF_ELSE_TAG_NAME + 1, true)) {
        return false;
    }
    // The cfquery grammar has only the external tokens up to CF_OUTPUT_START_TAG_NAME, but the
    // shared tag scanner also returns the cfml grammar's own tokens (<cfscript>, <cfquery>,
    // <cffunction>, <cfsavecontent>, <cfxml>, <cfcomponent>, </cfcomponent>, </#expr#>, ...).
    // Such a symbol indexes past this grammar's external symbol map. Refuse it: the runtime
    // restores the scanner's state before its next call, so whatever this scan pushed onto the
    // tag stacks is dropped with it.
    return lexer->result_symbol <= CF_OUTPUT_START_TAG_NAME;
}

unsigned tree_sitter_cfquery_external_scanner_serialize(void *payload, char *buffer) {
    Scanner *scanner = (Scanner *)payload;
    return serialize(scanner, buffer, true);
}

void tree_sitter_cfquery_external_scanner_deserialize(void *payload, const char *buffer, unsigned length) {
    Scanner *scanner = (Scanner *)payload;
    deserialize(scanner, buffer, length, true);
}

void tree_sitter_cfquery_external_scanner_destroy(void *payload) {
    Scanner *scanner = (Scanner *)payload;
    for (unsigned i = 0; i < scanner->tags.size; i++) {
        tag_free(&scanner->tags.contents[i]);
    }
    array_delete(&scanner->tags);

    for (unsigned i = 0; i < scanner->cf_tags.size; i++) {
        tag_free(&scanner->cf_tags.contents[i]);
    }
    array_delete(&scanner->cf_tags);
    ts_free(scanner);
}
