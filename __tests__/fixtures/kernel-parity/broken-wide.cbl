      * Broken lines that hold characters outside ASCII: Ünïcödé, 漢字, 😀.
       IDENTIFICATION DIVISION.
       PROGRAM-ID. WIDE1.
       DATA DIVISION.
       WORKING-STORAGE SECTION.
       01  WS-UNICODE          PIC X(20) VALUE 'Ünïcödé café'.
       01  WS-WIDE-SPACES      PIC X(4)　VALUE　'WIDE'.
       01  WS-PROG             PIC X(8) VALUE 'WIDEPGM'.
       01  WS-ROW              PIC X(80) VALUE 'Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀Q😀'.
       01  WS-HALF             PIC X VALUE.
       01  WS-LOST-2           PIC X.
       01  WS-ſ                PIC X(8) VALUE 'LONGS'.
       01  WS-BAD              PIC X(4) VALUE 'é😀' 漢 (( .
       01  WS-LOST             PIC X.
       01  WS-LAST             PIC X.
       PROCEDURE DIVISION.
       MAIN-PARA.
           DISPLAY 'Ünï 😀'
           MOVE 'é' TO WS-UNICODE.
           CALL '😀PGM' USING WS-BAD.
           CALL 'ÜPGM'.
           MOVE TO .
           EXEC CICS LINK PROGRAM(WS-PROG) END-EXEC
           EXEC CICS XCTL PROGRAM(WS-S) END-EXEC
           EXEC SQL INCLUDE ÜBER END-EXEC
           EXEC SQL INCLUDE MEMBER﻿X END-EXEC
           PERFORM END-PARA.
           STOP RUN.
       END-PARA.
           GO TO MAIN-PARA.
           MOVE 'x' TO WS-É 😀 ((.
           CALL 'SWALLOWED'.
