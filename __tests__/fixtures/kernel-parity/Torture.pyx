# cython: language_level=3
"""A made-up Cython module with every construct the Cython preParse rewrites.

Docstrings show Cython too, and stay as they are:
    cdef int x = 0
    cimport numpy as cnp
"""
cimport cython
cimport numpy as cnp
from cpython.datetime cimport datetime, timedelta
from libc.stdint cimport int64_t, INT64_MAX
from libc.stdlib cimport free, malloc
from .np_datetime cimport (
    npy_datetimestruct,
    pydatetime_to_dt64,
)
from .np_datetime import OutOfBoundsDatetime
import numpy as np

include "helpers.pxi"

DEF BUFFER_SIZE = 64

IF UNAME_SYSNAME == "Windows":
    SEPARATOR = "\\"
ELIF UNAME_SYSNAME == "Darwin":
    SEPARATOR = ":"
ELSE:
    SEPARATOR = "/"

ctypedef unsigned long long uint64_alias
ctypedef double (*scale_func)(double value) noexcept nogil
ctypedef (int64_t, int64_t) pair_t

ctypedef fused numeric_t:
    int64_t
    double
    unsigned long

cdef extern from "date_conversions.h" nogil:
    """
#include <stdint.h>
    """
    ctypedef struct pandas_datetime_struct:
        int64_t year
        int32_t month, day
    int64_t make_ordinal(pandas_datetime_struct* dts)

cdef struct Moments:
    double mean
    double m2, m3
    char label[16]

cdef packed struct Packed:
    int64_t value

cpdef enum Resolution:
    RESO_NS = 0
    RESO_US = 1

cdef enum Inline: RED, GREEN

cdef enum:
    MAX_DEPTH = 32

cdef struct Forward

cdef:
    int64_t _counter = 0
    object _cache = {}

cdef object _no_input = object()
cdef bint _flag
cdef public double SCALE = 1.5


@cython.boundscheck(False)
@cython.wraparound(False)
cdef inline int64_t shift_value(int64_t* values, Py_ssize_t n, int64_t k=1) noexcept nogil:
    cdef:
        Py_ssize_t i, count = 0
        int64_t total = 0, extra = 0
        double* out = <double*>malloc(n * sizeof(double))
        Moments m
        enum:
            LOCAL_LIMIT = 8
    with nogil:
        for i in range(n):
            total += values[i] * k
    free(out)
    return total


cpdef double scale(double value, scale_func fn=NULL) except? -1:
    return fn(value) if fn is not NULL else value


cdef int _check(npy_datetimestruct *dts, const int64_t[:, ::1] stamps not None) except -1:
    pydatetime_to_dt64(datetime.now(), &dts[0])
    return <int>dts.year


cdef void _cleanup(char **buffers, Py_ssize_t n) except *:
    for i from 0 <= i < n by 2:
        free(buffers[i])


cdef int64_t _forward(int64_t x)


def roll_values(ndarray[int64_t, ndim=1] values not None, object tz=None, *, bint strict=False):
    cdef int64_t limit = INT64_MAX
    message = f"limit {<object>limit} at {_check(&limit, values)}"
    return shift_value(&values[0], len(values)), message, 0x7FFFFFFFFFFFFFFFULL, c'x'


cdef class Offset:
    """A base offset."""
    cdef readonly:
        int64_t n
        bint normalize
    cdef public object name
    cdef dict _cache

    def __init__(self, int64_t n=1, bint normalize=False):
        self.n = n
        self.normalize = normalize

    cpdef Offset copy(self):
        return type(self)(self.n)

    cdef inline bint _is_normalized(self, datetime dt) noexcept:
        return dt.hour == 0


cdef class WeekOffset(Offset):
    cdef int weekday

    cpdef int64_t _get_offset_day(self, datetime other) except? -1:
        cdef:
            npy_datetimestruct dts
            int64_t day = <int64_t>other.day
        return shift_value(&day, 1)

    def apply(self, Offset other not None):
        return self._get_offset_day(other) + scale(1.0)


cdef union Number:
    int64_t i
    double f

ctypedef struct pair_struct:
    int64_t left, right

ctypedef union raw_t:
    char bytes[8]
    int64_t value

ctypedef enum Flags:
    FLAG_A = 1,
    FLAG_B,

cdef public enum Visibility:
    """Members on lines of their own, one with a trailing comma."""
    HIDDEN,
    SHOWN

ctypedef public int64_t index_t  # an alias with a comment
ctypedef const char* name_t "const char *"
ctypedef struct named_t "c_named_t":
    int x
ctypedef double vec_t[4]


cdef extern from *:
    """
    static inline int add_one(int x) { return x + 1; }
    #define LIMIT 8
    """
    int add_one(int x) nogil
    const int LIMIT


cdef extern from "tokenizer.h" namespace "pd" nogil:
    ctypedef enum ParserState:
        START_RECORD
        START_FIELD,
        IN_FIELD = 4

    enum: ERROR_OVERFLOW, ERROR_INVALID_CHARS

    enum:
        CALLING_READ_FAILED = 2

    ctypedef struct tokenizer_t:
        char *stream
        int64_t lines

    cdef union value_t:
        int64_t i
        double f

    ctypedef char* (*read_callback)(void *src, size_t nbytes,
                                    int *status)

    int tokenize_nrows(
        tokenizer_t *self, uint64_t nrows
    ) except -1
    struct tm* to_tm(int64_t stamp)
    vector[int] split_lines(const char *text)
    int64_t NPY_DATETIME_NAT  # a variable: no node
    npy_datetimestruct _MIN_DTS, _MAX_DTS

    cppclass Buffer:
        Buffer()
        int size()


def use_tokenizer(tokenizer_t *t):
    if tokenize_nrows(t, 1) == ERROR_OVERFLOW:
        return add_one(LIMIT)
    return to_tm(0)


# Python's keywords beside a star or in sizeof(...), a header a backslash
# joins, an enum's comma-separated members, a struct's alias.
ctypedef struct tm tm_t

cdef enum Pair:
    LEFT = 1, RIGHT = 2

cdef enum Sides: TOP = 1, BOTTOM = 2

cdef extern from "time.h":
    ctypedef union tz_u tz_t


def keyword_star():
    pick = lambda *, k=0: k
    return pick(k=sizeof(i for i in range(3)))


cdef int joined(int x) \
        nogil:
    return x
