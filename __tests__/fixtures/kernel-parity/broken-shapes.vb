' broken-shapes.vb: one error per region, each local, so every region's
' symbols survive. The errors are the ones real VB.NET code has for this
' grammar (an omitted first argument, a one-line If that adds a handler, a
' Default property) and plain damage.
Imports System
Imports System.Collections.Generic

Namespace Acme.Billing

    ''' <summary>An invoice.</summary>
    Public Class Invoice
        Inherits BaseDoc
        Implements IPrintable, IComparable(Of Invoice)

        Private _total As Decimal = Compute(1)
        Public Event Changed As EventHandler

        Default Public ReadOnly Property Item(i As Integer) As Line
            Get
                Return Lines(i)
            End Get
        End Property

        Public Sub New(id As Integer)
            Init(id)
        End Sub

        Public Function Total() As Decimal
            Save(, True)
            Return Sum(_total)
        End Function

        Sub Watch()
            If Enabled Then AddHandler Responser.Received, AddressOf OnReceived
            Attempt()
        End Sub

        Public Shared Function Make() As Invoice
            With Registry.Current
                .Validate()
                .Count = .Count + 1
            End With
            Return New Invoice(2) With {.Total = 3}
        End Function

        Sub Odd()
            y = ().Baz
            With ()
                .Run()
            End With
            Settle()
        End Sub
    End Class

    Public Module Helpers
        Function Twice(x As Integer) As Integer
            Return Double(x, )
        End Function

        Sub Tail()
            Log("x")
        End Sub
    End Module

    Public Enum Kind
        A
        B
    End Enum

End Namespace
