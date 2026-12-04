      * A record copybook with local errors.
       01  CUST-REC.
           05 CUST-ID          PIC 9(5).
           05 CUST-NAME        PIC ((X.
           05 CUST-ADDR.
              10 CUST-STREET   PIC X(20).
              10               PIC X(10).
              10 CUST-ZIP      PIC 9(5)) .
           05 CUST-FLAG        PIC X.
              88 CUST-ACTIVE   VALUE 'A'.
              88               VALUE 'G'.
           05 CUST-HALF        PIC X VALUE.
           05 CUST-LOST        PIC X.
           COPY SUBREC.
       01  CUST-TOTAL          PIC 9(7)V99 VALUE (( 0.
       01  CUST-LOST-2         PIC X.
       01  CUST-END            PIC X.
