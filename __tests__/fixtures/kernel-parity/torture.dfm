object frmMain: TfrmMain
  Left = 0
  Top = 0
  Caption = 'object fake: TFake'
  OnCreate = FormCreate
  OnDestroy = FormDestroy
  OnClose = Form.Close
  onShow = lowerCaseIsNoEvent
  OnPaint=NoSpaces
  OnResize = Handler extra
  OnKeyDown =
	OnActivate	=	TabbedHandler
  DesignSize = (
    640
    480)
  inherited pnlTop: TPanel [0]
    Lines.Strings = (
      'object Inside: TInside'
      'OnClick = InsideClick'
      (1 2)
      'object Missed: TMissed'
      OnClick = AfterEarlyEnd
      'end')
    object lblTitle : TLabel
      Caption = 'end'
    end
    inline fraSearch:TfraSearch
      OnEnter = SearchEnter
      Columns = <
        item
          Width = 100
          SubItems = <
            item
            end>
          OnClick = InNestedCollection
        end
        item
          OnClick = InCollection
        end>
      Columns = <>
      OnExit = SearchExit
    end
  end
  object imgLogo: TImage
    Picture.Data = {
      0A544A504547496D616765C0410000FFD8FFE000104A46494600010101004800
      48000056656E640D0A6F626A6563742058203A20590D0A656E64FFDB00430003
      0202020202030202020303030304060404040404080606050609080A0A090809}
    OnClick = imgLogoClick
  end
  object Object1: TObject1 = (
    'swallowed')
  objectX: TNotAComponent
  object 9lives: T2
    OnClick = DigitNamed
  end
  object A_1: _T
    OnClick = Under_Score1
  endx
  end;
  end
  object Grid: TStringGrid
    ColWidths = (
      64
      64)
  end
end
end
object AfterTheRoot: TStray
  OnClick = StrayClick
object Unclosed: TUnclosed
  OnClick = UnclosedClick
  Items.Strings = (
    'never closed'
