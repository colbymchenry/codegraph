Imports System.Text
' a top-level script: statements outside any type
Dim topLevel As New Foo(Bar())
Dim t1 = Make(), t2 As Integer
Const Limit As Integer = 3
Console.WriteLine(DirectCast(o, Widget).Name)
With Config
    .Load()
End With

Class Holder
    Dim classLevel = Compute()
    Private _x As Integer
    With Setup
        .Apply(1)
    End With
    Dim local As New Holder
    Public Sub Run()
        Dim v = Factory.Make().Value
    End Sub
End Class

Module Entry
    Sub Main()
        Dim h As New Holder()
        h.Run()
    End Sub
End Module