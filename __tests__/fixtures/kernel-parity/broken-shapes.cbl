      * Broken shapes in a fixed-format program. COBOL's error recovery
      * keeps an error in a data entry to the next entry, and one in a
      * statement often to the end of the division, so the statements
      * that swallow what follows them come last.
       IDENTIFICATION DIVISION.
       PROGRAM-ID. BROKEN1.
       DATA DIVISION.
       WORKING-STORAGE SECTION.
       01  WS-PROG             PIC X(8) VALUE 'SUBPROG1'.
       01  WS-TRANID           PIC X(4) VALUE 'CB00'.
       01  WS-GROUP.
           05 WS-A             PIC X.
              88 WS-A-YES      VALUE 'Y'.
              88               VALUE 'N'.
           05 FILLER           PIC X(3).
           05                  PIC X(3).
           05 WS-B             PIC ((9.
           05 WS-C             PIC X.
       01  WS-HALF             PIC X VALUE.
       01  WS-LOST-1           PIC 9(4).
           ))) COPY NOTSEEN.
       01  WS-LOST-2           PIC X.
       77  WS-COUNT            PIC 9(4) VALUE 0.
       123 WS-ODD-LEVEL        PIC X.
       01  WS-LOST-3           PIC X.
           COPY CPYBOOK1.
       01  WS-Q                PIC 9(5)) .
       01  WS-LAST             PIC X.
       PROCEDURE DIVISION.
       MAIN-PARA.
           PERFORM INIT-PARA
           MOVE TO .
           MOVE 'X' TO WS-A
           PERFORM THRU CALC-EXIT.
           ADD 1 TO WS-COUNT
           CALL 'STATPGM' USING WS-GROUP
           CALL '' USING WS-GROUP.
           GO TO.
           MOVE 1 TO.
           EXEC CICS LINK PROGRAM(WS-PROG) END-EXEC
           EXEC CICS RETURN TRANSID(WS-TRANID) END-EXEC
           COPY PROCBOOK.
           COPY .
           STOP RUN.
       INIT-PARA
           MOVE ZERO TO WS-COUNT.
       CALC-SECTION SECTION.
       CALC-PARA.
           MOVE 1 TO WS-A WS-B GIVING.
           PERFORM MAIN-PARA THRU INIT-PARA.
       CALC-EXIT.
           EXIT.
       LAST-PARA.
           CALL 'BEFORE-THE-END'.
           SUBTRACT 1 FROM.
           CALL 'SWALLOWED'.
           EXEC SQL INCLUDE SQLCA
