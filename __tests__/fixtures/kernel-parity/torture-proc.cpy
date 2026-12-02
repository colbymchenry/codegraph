      * procedure copybook
           MOVE 1 TO PRE-FIELD.
           CALL 'PREPGM'.
       COPY-PARA-1.
           PERFORM COPY-PARA-2.
           ADD 1 TO WS-CNT.
           COPY INNER.
       COPY-SEC SECTION.
       COPY-PARA-2.
           EXEC CICS RETURN TRANSID('TX01') END-EXEC.
           GO TO COPY-PARA-1.
