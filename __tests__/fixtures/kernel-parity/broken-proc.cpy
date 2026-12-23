      * A procedure copybook with local errors.
           MOVE 1 TO WS-BEFORE.
           CALL 'BEFOREPGM'.
       COPY-PARA-1.
           PERFORM COPY-PARA-2
           MOVE TO .
           CALL 'INCOPY' USING WS-A
       COPY-PARA-2.
           ADD 1 TO WS-COUNT GIVING WS-TOTAL.
           MOVE 1 TO.
           GO TO COPY-PARA-1.
       COPY-SEC SECTION.
       COPY-PARA-3.
           EXEC CICS RETURN TRANSID('ab1') END-EXEC
           PERFORM THRU COPY-PARA-1.
       COPY-PARA-4.
           CALL 'LAST'.
           COMPUTE WS-X = ( .
           CALL 'SWALLOWED'.
