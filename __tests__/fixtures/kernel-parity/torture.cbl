      * Torture program one: data, copybooks, EXEC blocks, writes.
       IDENTIFICATION DIVISION.
       PROGRAM-ID. TORT1.
       AUTHOR. SOMEBODY.
       ENVIRONMENT DIVISION.
       INPUT-OUTPUT SECTION.
       FILE-CONTROL.
           SELECT CUST-FILE ASSIGN TO CUSTFILE
               ORGANIZATION IS SEQUENTIAL.
       DATA DIVISION.
       FILE SECTION.
       FD  CUST-FILE.
       01  CUST-REC.
           05 CUST-ID          PIC 9(5).
           05 CUST-NAME        PIC X(30).
       WORKING-STORAGE SECTION.
       01  WS-PROG             PIC X(8) VALUE 'SUBPROG1'.
       01  WS-TRANID           PIC X(4) VALUE 'CB00'.
       01  WS-XCTL-TARGET      PIC X(8) VALUE "XCTLPGM".
       77  WS-COUNT            PIC 9(4) VALUE 0.
       01  WS-GROUP.
           05 WS-A             PIC X.
              88 WS-A-YES      VALUE 'Y'.
              88 WS-A-NO       VALUE 'N'.
           05 FILLER           PIC X(3).
           05 WS-B.
              10 WS-B1         PIC 9.
              10 WS-B2         PIC 9.
           05 WS-C             PIC X.
       66  WS-REN RENAMES WS-A THRU WS-C.
       01  WS-TABLE.
           05 WS-ITEM OCCURS 10 TIMES PIC X(2).
           COPY CPYBOOK1.
       01  WS-AFTER-COPY       PIC X.
           EXEC SQL INCLUDE SQLCA END-EXEC.
           EXEC SQL
               DECLARE C1 CURSOR FOR SELECT * FROM T
           END-EXEC.
       01  WS-UNICODE          PIC X(20) VALUE 'Ünïcödé café'.
       01  WS-WIDE-SPACES      PIC X(4)　VALUE　'WIDE'.
       01  WS-TOTAL            PIC 9(7)V99.
       LINKAGE SECTION.
       01  LK-AREA.
           05 LK-FIELD         PIC X(10).
       PROCEDURE DIVISION USING LK-AREA.
       MAIN-PARA.
           PERFORM INIT-PARA
           PERFORM CALC-PARA THRU CALC-EXIT
           MOVE 'X' TO WS-A WS-B1
           MOVE WS-A TO WS-ITEM(3)
           MOVE SPACES TO WS-B1 OF WS-B
           ADD 1 TO WS-COUNT
           ADD WS-B1 WS-B2 GIVING WS-TOTAL
           SUBTRACT 1 FROM WS-COUNT
           SUBTRACT 1 FROM WS-COUNT GIVING WS-TOTAL
           COMPUTE WS-TOTAL = WS-TOTAL * 2
           MOVE 0 TO RETURN-CODE
           CALL 'STATPGM' USING WS-GROUP
           CALL WS-PROG USING WS-GROUP
           IF WS-A-YES
              PERFORM NESTED-PARA
              CALL "DQPGM"
           ELSE
              GO TO EXIT-PARA
           END-IF
           EXEC CICS LINK PROGRAM('LINKPGM') COMMAREA(WS-GROUP)
           END-EXEC
           EXEC CICS XCTL PROGRAM(WS-XCTL-TARGET) END-EXEC
           EXEC CICS RETURN TRANSID(WS-TRANID) END-EXEC
           EXEC CICS START TRANSID('AB12') END-EXEC
           COPY PROCBOOK.
           DISPLAY 'Ünï 😀' MOVE 1 TO WS-COUNT
           EXEC SQL INCLUDE ÜBER END-EXEC
           STOP RUN.
       INIT-PARA.
           MOVE ZERO TO WS-COUNT.
       CALC-SECTION SECTION.
       CALC-PARA.
           COMPUTE WS-B1 WS-B2 = 1.
       CALC-EXIT.
           EXIT.
       NESTED-PARA.
           DISPLAY 'NESTED'.
       EXIT-PARA SECTION.
           GOBACK.
