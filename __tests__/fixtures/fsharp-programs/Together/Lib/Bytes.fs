module Shop.Bytes

open System

type Bytes =
    static member Of (value: char, isLittleEndian: bool) = Bytes.Of (int16 value, isLittleEndian)
    static member Of (value: int16, isLittleEndian: bool) = if not isLittleEndian then [| byte value |] else [||]
    static member Of (value: int, isLittleEndian) = if not isLittleEndian then [| byte value |] else [||]
    static member Of (value: int64, isLittleEndian) = if not isLittleEndian then [| byte value |] else [||]
    static member Of (value: uint16, isLittleEndian) = Bytes.Of (int16 value, isLittleEndian)
    static member Of (value: uint32, isLittleEndian) = Bytes.Of (int value, isLittleEndian)
    static member Of (value: float, isLittleEndian) =
        let mutable value = value
        Bytes.Of (int64 value, isLittleEndian)
    static member Of (value: Guid, isLittleEndian) =
        let bytes = value.ToByteArray ()
        if isLittleEndian then bytes else [||]
