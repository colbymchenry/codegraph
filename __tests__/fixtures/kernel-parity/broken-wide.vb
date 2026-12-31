' broken-wide.vb: a VB.NET file with a parse error and characters outside
' ASCII. The grammar's scanner asks the platform about characters, so the
' kernel reads such a file only when its tree is clean; this one defers.
Public Class Grüße
    Public Function Größe() As Integer
        Return Messen("ü😀"
    End Function

    Public Sub Hallo()
        Ausgabe(Größe())
    End Sub
End Class
