      * data copybook
       01  CUST-REC.
           05 CUST-ID          PIC 9(5).
           05 CUST-NAME        PIC X(30).
              88 NAME-EMPTY    VALUE SPACES.
           COPY NESTED1.
       01  CUST-TOTAL          PIC 9(7) VALUE 0.
           EXEC SQL INCLUDE SQLCA END-EXEC.
