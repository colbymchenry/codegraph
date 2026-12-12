Option Strict On
Imports System.Collections.Generic
Imports Alias1 = Some.Namespace
Imports Global.Company.Product
Imports Gen = System.Collections.Generic.List(Of String)
Imports Short1 = List(Of String)

' Banner comment (the comment token carries the blank lines above it)
Namespace Foo.Bar
    ''' <summary>Widget doc</summary>
    ''' second line
    <Serializable>
    Public Class Widget
        Inherits BaseWidget(Of String)
        Implements IFoo, Ns.IBar(Of Integer), Global.Ns.IThing

        Private _count As Integer = Compute(1)
        Public Shared SharedCache As New Dictionary(Of String, Integer)
        Dim a, b As String
        Const MaxSize As Integer = 10
        Public Shared ReadOnly Empty As Widget = New Widget(0)
        <Obsolete> Private _f As Widget = New Widget()
        ' detached comment

        Friend Dimension As Integer
        Public Event Changed As EventHandler
        Public Event Changed2(sender As Object)

        ''' ctor doc
        Public Sub New(x As Integer)
            MyBase.New(Seed(x))
            _count = x
        End Sub

        ''' Name doc
        Public Property Name As String
        Public Property Size As Integer = Helper.Default
        Property NoMods As String
        <Browsable(False), Category(GetCat())>
        Public Property Attributed As Integer = Seed(1)
        Public Property Items As New List(Of Widget)
        Public ReadOnly Property Total As Integer
            Get
                Return Calc(_count) + Me.Offset
            End Get
        End Property
        Public Property Item(index As Integer) As String
            Get
                Return Lookup(index)
            End Get
            Set(value As String)
                Store(index, value)
            End Set
        End Property

        ''' Builds it.
        Protected Friend Overridable Function Build(Of T)(ByVal n As Integer, Optional m As Integer = Holder.SharedCache) As List(Of T)
            Dim r = New List(Of T)()
            r.Add(Nothing)
            Helper.Run(n)
            Me.Save()
            Process()
            Dim y = items(0)
            Dim sb As New StringBuilder
            With sb
                .Append("x")
                Dim l = .Length
            End With
            With Me._h
                .Title = "x"
                With .Inner
                    .Run()
                    Dim q = .Value
                    .Child.Go()
                End With
            End With
            Dim p = New Point With {.X = 1, .Y = .X}
            Dim anon = New With {.A = 1, .B = Me.Value}
            Dim s = DirectCast(obj, Widget).Size
            Dim s2 = CType(obj, System.Drawing.Point).X
            Dim s3 = TryCast(obj, Ns.Holder).Inner.Name
            Dim z = New Holder().Normal
            Dim w = New System.Windows.Forms.ListBox()
            Dim w2 = New Ns.Holder
            Dim arr = New Widget(5) {}
            Dim arr2 = New Widget(5)
            Dim arr3 = New Integer(3) {}
            Dim g = items.OfType(Of Panel)()
            Dim g2 = Factory.Make(Of Widget)(1)
            System.IO.File.Delete("x")
            My.Settings.Save()
            String.Join(",", xs)
            Integer.Parse("1")
            Me.Value = (CType(o, Thing)).Count
            Dim fn = Function(v) v.Length
            Dim act As Action = Sub()
                                    DoWork(1)
                                End Sub
            MyBase.Finish()
            MyClass.Again()
            q.Item(0).Do()
            Call Execute()
            RaiseEvent Changed(Me, EventArgs.Empty)
            AddHandler Changed, AddressOf OnChanged
            Return Factory.Create().Build()
        End Function

        Public Async Function LoadAsync() As Task(Of Widget)
            Await Task.Delay(1)
            Return Nothing
        End Function

        Shared Sub Main()
            Console.WriteLine(AppSession.SessionId)
            AppSession.CurrentUser = "demo"
            Dim lst As New List(Of Integer) From {1, 2}
            For Each it In lst
                Total += it
            Next
        End Sub

        Private Sub OnChanged(sender As Object, e As EventArgs) Handles btn.Click, Me.Load
        End Sub

        Public Function Nullable() As Integer?
            Return 0
        End Function
        Public Function Arr() As Integer()
            Return Nothing
        End Function
        Public Function Nested() As Dictionary(Of String, List(Of Integer))
            Return Nothing
        End Function
        Public Function Qualified() As System.IO.Stream
            Return Nothing
        End Function
        Public Function Uni() As Résumé
            Return Nothing
        End Function
        Private Function Implemented() As String Implements IFoo.GetIt
            Return CStr(Me)
        End Function

        Public Shared Operator +(x As Widget, y As Widget) As Widget
            Return Combine(x, y).Result.Value
        End Operator

        Public Custom Event Ready As EventHandler
            AddHandler(value As EventHandler)
                Register(value)
            End AddHandler
            RemoveHandler(value As EventHandler)
                Unregister(value)
            End RemoveHandler
            RaiseEvent(sender As Object, e As EventArgs)
                Fire(sender)
            End RaiseEvent
        End Event
    End Class

    Public Module Util
        Declare Function GetWindowLong Lib "user32" (hwnd As IntPtr, idx As Integer) As Integer
        Private Declare Auto Sub Beep Lib "kernel32" Alias "Beep2" ()
        ''' a callback
        Public Delegate Sub Callback(x As Integer, Optional d As Integer = DefaultOf())
        Friend Function Twice(x As Integer) As Integer
            Return x * 2
        End Function
        Public Class NestedInModule
            Private Shared Sub Go()
                Twice(2)
            End Sub
        End Class
    End Module

    Public Interface IFoo
        Inherits IBase, IOther(Of A, B)
        Sub DoIt()
        Function GetIt() As String
        Property Value As Integer
        ReadOnly Property Count As Integer
        Event Fired As EventHandler
        Sub [Stop]()
    End Interface

    Public Structure Point
        Implements IComparable
        Public X As Integer
        Public Y As Integer
        Public Sub Move()
            X += 1
            Me.Y = Clamp(Me.Y)
        End Sub
    End Structure

    ''' The colors.
    Public Enum Color As Byte
        Red = 1
        <Description("g")> Green
        Blue = Red Or Compute(2)
    End Enum

    Public MustInherit Class Shape
        Inherits Base(Of Outer(Of Inner))
        Public MustOverride Function Area() As Double
        Public MustOverride ReadOnly Property Name As String
    End Class

    Partial Class Widget
        Private Sub Extra()
            Partial1()
        End Sub
    End Class
End Namespace

Namespace Second
    Class Other
        Sub M()
            Other.Shared1()
        End Sub
    End Class
End Namespace
