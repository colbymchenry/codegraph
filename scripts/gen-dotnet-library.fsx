// Regenerate src/resolution/dotnet-library.json: the public types and members
// of FSharp.Core and of .NET's reference assemblies, as the F# compiler reads
// them. The F# resolver looks a type up there when a project does not declare
// it (`Lazy<T>.Value`, `List.map`, `Some v`), to tell what a value written
// through it is.
//
//   dotnet fsi --quiet -r:<SDK>/FSharp/FSharp.Compiler.Service.dll --exec scripts/gen-dotnet-library.fsx \
//     <SDK>/FSharp/FSharp.Core.dll <dotnet>/packs/Microsoft.NETCore.App.Ref/<version>/ref/<tfm> src/resolution/dotnet-library.json
//
// <SDK> is a .NET SDK's folder (`dotnet --list-sdks`). Nothing is downloaded,
// and nothing of this is needed to build or run codegraph: the file is checked in.
//
// The file is JSON, one entity a line. Strings and types are written once and
// named by their index:
//   opened    the paths F# opens in every file
//   short     [name, path]: a path that starts with the name is read as starting with the path
//   strings   every name
//   types     [0] not read | [1, entity, argument…] | [2, i] the entity's i-th type parameter
//             | [3, i] the member's | [4, from, to] a function | [5, item…] a tuple
//             | [6, of, rank] an array | [7, of] a reference to a value
//   entities  [full name, path, name, kind, type parameters, flags, base, abbreviated, interfaces, members, fields, cases, indexer, unmeasured]
//             flags: 1 opened by itself, 2 written through its name only, 4 no type can inherit it
//             indexer: the member `x.[i]` reads, where the type names one (`Chars` of a string)
//             unmeasured: of a number with a unit of measure (`float<'u>`), the number it is without one
//   a member  [name, kind, flags, type parameters, groups, result, constraints, extended, solved, members]
//             kind: v a module's value, m a method, p a property, c a constructor
//             flags: 1 static, 2 an extension
//             a parameter is a type, or [type, flags]: 1 out, 2 optional, 4 takes the rest
//             constraints: [type parameter, type it is at least]
//             solved: the type parameters each call resolves by the members its arguments have (`^T`)
//             members: [[type…], name, static, [argument type…], result]: one of the types has that member,
//             for `(^T or ^U): (static member (+): ^T * ^U -> ^V)`; the name is as F# source writes it
//             An operator is named without its parentheses, in a type and in a module alike: `+`.
//   a field   [name, flags, type]; a case [name, [field type…]]
open System
open System.IO
open System.Text
open System.Collections.Generic
open System.Reflection
open System.Reflection.Metadata
open System.Reflection.PortableExecutable
open FSharp.Compiler.CodeAnalysis
open FSharp.Compiler.Symbols

let args = fsi.CommandLineArgs |> Array.skip 1
let core, pack, out = args.[0], args.[1], args.[2]
let references = Array.append (Directory.GetFiles(pack, "*.dll")) [| core |]
let checker = FSharpChecker.Create()
let source = Path.Combine(Path.GetTempPath(), "codegraph-dotnet-library.fs")
File.WriteAllText(source, "module Empty\n")
let options =
  { checker.GetProjectOptionsFromCommandLineArgs("Empty.fsproj",
      [| yield "-o:Empty.dll"; yield "-a"; yield "--noframework"; yield "--targetprofile:netcore"
         for r in references do yield "-r:" + r |]) with SourceFiles = [| source |] }
let project = checker.ParseAndCheckProject options |> Async.RunSynchronously

let attempt (read: unit -> 'a) (otherwise: 'a) = try read () with _ -> otherwise
let noParameters = List<FSharpGenericParameter>() :> IList<FSharpGenericParameter>

/// What tells an entity from every other: .NET's full name, and for one .NET has none for (an
/// abbreviation, or a type F# itself defines, as `byref<'T>`), the path F# reads it by.
let keyOf (e: FSharpEntity) =
  match attempt (fun () -> e.TryFullName) None with
  | Some name -> Some name
  | None -> attempt (fun () -> Some (e.AccessPath + "." + e.CompiledName)) None

let found = Dictionary<string, FSharpEntity>()
let rec collect (e: FSharpEntity) =
  if e.Accessibility.IsPublic && not e.IsArrayType then
    match keyOf e with
    | Some key when not (found.ContainsKey key) ->
      found.[key] <- e
      for nested in attempt (fun () -> List.ofSeq e.NestedEntities) [] do collect nested
    | _ -> ()
let mutable opened : string list = []
let mutable versions : string list = []
/// F# reads what its own library keeps under `Microsoft` from the root too: `FSharp.Reflection` is `Microsoft.FSharp.Reflection`.
let mutable short : (string * string) list = []
for assembly in project.ProjectContext.GetReferencedAssemblies() do
  for e in attempt (fun () -> List.ofSeq assembly.Contents.Entities) [] do collect e
  if assembly.SimpleName = "FSharp.Core" then
    let under = "Microsoft."
    short <-
      attempt (fun () -> List.ofSeq assembly.Contents.Entities) []
      |> List.choose (fun e -> attempt (fun () -> Some e.AccessPath) None)
      |> List.filter (fun path -> path.StartsWith under)
      |> List.map (fun path -> path.Substring(under.Length).Split('.').[0])
      |> List.distinct
      |> List.map (fun name -> name, under + name)
    for a in assembly.Contents.Attributes do
      let value () = a.ConstructorArguments |> Seq.map (fun (_, v) -> string v) |> Seq.head
      if a.AttributeType.DisplayName = "AutoOpenAttribute" then opened <- opened @ [ value () ]
      if a.AttributeType.DisplayName = "AssemblyFileVersionAttribute" then versions <- [ "FSharp.Core " + value () ]
versions <- versions @ [ "Microsoft.NETCore.App.Ref " + Path.GetFileName(Path.GetDirectoryName(Path.GetDirectoryName pack)) ]

let keys = found.Keys |> Seq.sortWith (fun a b -> String.CompareOrdinal(a, b)) |> Array.ofSeq
let indexOf = Dictionary<string, int>()
keys |> Array.iteri (fun i key -> indexOf.[key] <- i)

let strings = Dictionary<string, int>()
let stringList = List<string>()
let str (s: string) =
  match strings.TryGetValue s with
  | true, i -> i
  | _ ->
    strings.[s] <- stringList.Count
    stringList.Add s
    stringList.Count - 1

let types = Dictionary<string, int>()
let typeList = List<string>()
let typeRef (json: string) =
  match types.TryGetValue json with
  | true, i -> i
  | _ ->
    types.[json] <- typeList.Count
    typeList.Add json
    typeList.Count - 1
let unread = typeRef "[0]"
let join (items: seq<string>) = String.Join(",", items)

let rec typeOf (own: IList<FSharpGenericParameter>) (listed: IList<FSharpGenericParameter>) (t: FSharpType) : int =
  let self = typeOf own listed
  attempt (fun () ->
    // A unit of measure that is another name of units is written by its own name: the compiler service does not
    // return from stripping one made of others (`farad`, which is `coulomb / volt`).
    let isUnit = attempt (fun () -> t.HasTypeDefinition && t.TypeDefinition.IsMeasure) false
    let t = if not isUnit && t.IsAbbreviation then t.StripAbbreviations() else t
    if t.IsGenericParameter then
      let name = t.GenericParameter.Name
      let at (ps: IList<FSharpGenericParameter>) = ps |> Seq.tryFindIndex (fun p -> p.Name = name)
      match at listed, at own with
      | Some i, _ -> typeRef (sprintf "[3,%d]" i)
      | None, Some i -> typeRef (sprintf "[2,%d]" i)
      | None, None -> unread
    elif t.IsFunctionType then typeRef (sprintf "[4,%d,%d]" (self t.GenericArguments.[0]) (self t.GenericArguments.[1]))
    elif t.IsTupleType then typeRef (sprintf "[5,%s]" (join (t.GenericArguments |> Seq.map (self >> string))))
    elif t.HasTypeDefinition then
      let e = t.TypeDefinition
      if e.IsArrayType then typeRef (sprintf "[6,%d,%d]" (self t.GenericArguments.[0]) e.ArrayRank)
      elif e.IsByRef then typeRef (sprintf "[7,%d]" (self t.GenericArguments.[0]))
      else
        match keyOf e |> Option.bind (fun key -> match indexOf.TryGetValue key with | true, i -> Some i | _ -> None) with
        | Some i -> typeRef (sprintf "[1,%s]" (join (Seq.append [ string i ] (t.GenericArguments |> Seq.map (self >> string)))))
        | None -> unread
    else unread) unread

// The compiler service lists the fields of an F# type and of an enum, and no field of a type another
// .NET language wrote (`String.Empty`, `Int32.MaxValue`): those are read from the assemblies themselves.
let rec definitionName (reader: MetadataReader) (handle: TypeDefinitionHandle) : string =
  let d = reader.GetTypeDefinition handle
  let name = reader.GetString d.Name
  let outer = d.GetDeclaringType()
  if outer.IsNil then (let space = reader.GetString d.Namespace in if space = "" then name else space + "." + name)
  else definitionName reader outer + "." + name

let rec referenceName (reader: MetadataReader) (handle: TypeReferenceHandle) : string =
  let r = reader.GetTypeReference handle
  let name = reader.GetString r.Name
  if r.ResolutionScope.Kind = HandleKind.TypeReference then referenceName reader (TypeReferenceHandle.op_Explicit r.ResolutionScope) + "." + name
  else (let space = reader.GetString r.Namespace in if space = "" then name else space + "." + name)

let entityNamed (key: string) =
  match indexOf.TryGetValue key with
  | true, i -> sprintf "[1,%d]" i
  | _ -> "[0]"

/// A field's type as the file writes one, read from the assembly's own description of it.
let fieldTypes =
  { new ISignatureTypeProvider<string, unit> with
      member _.GetPrimitiveType code = entityNamed ("System." + string code)
      member _.GetTypeFromDefinition(reader, handle, _) = entityNamed (definitionName reader handle)
      member _.GetTypeFromReference(reader, handle, _) = entityNamed (referenceName reader handle)
      member this.GetTypeFromSpecification(reader, context, handle, _) = reader.GetTypeSpecification(handle).DecodeSignature(this, context)
      member _.GetGenericInstantiation(generic, arguments) =
        if generic = "[0]" then generic
        else generic.Substring(0, generic.Length - 1) + String.Join("", arguments |> Seq.map (fun a -> "," + string (typeRef a))) + "]"
      member _.GetSZArrayType element = sprintf "[6,%d,1]" (typeRef element)
      member _.GetArrayType(element, shape) = sprintf "[6,%d,%d]" (typeRef element) shape.Rank
      member _.GetByReferenceType element = sprintf "[7,%d]" (typeRef element)
      member _.GetPointerType _ = "[0]"
      member _.GetPinnedType element = element
      member _.GetModifiedType(_, unmodified, _) = unmodified
      member _.GetFunctionPointerType _ = "[0]"
      member _.GetGenericTypeParameter(_, index) = sprintf "[2,%d]" index
      member _.GetGenericMethodParameter(_, _) = "[0]" }

/// The public fields each assembly declares, by the type's key: a name, whether it is static, its type.
let declaredFields = Dictionary<string, List<string * bool * int>>()
/// The types no type can inherit, by key.
let sealedTypes = HashSet<string>()
for path in references do
  attempt (fun () ->
    use stream = File.OpenRead path
    use image = new PEReader(stream)
    if image.HasMetadata then
      let reader = image.GetMetadataReader()
      for handle in reader.TypeDefinitions do
        let key = definitionName reader handle
        if reader.GetTypeDefinition(handle).Attributes &&& TypeAttributes.Sealed = TypeAttributes.Sealed then sealedTypes.Add key |> ignore
        if indexOf.ContainsKey key && not (declaredFields.ContainsKey key) then
          let fields = List<string * bool * int>()
          for field in reader.GetTypeDefinition(handle).GetFields() do
            let f = reader.GetFieldDefinition field
            let has (flag: FieldAttributes) = f.Attributes &&& flag = flag
            if f.Attributes &&& FieldAttributes.FieldAccessMask = FieldAttributes.Public && not (has FieldAttributes.SpecialName) then
              fields.Add((reader.GetString f.Name, has FieldAttributes.Static, typeRef (attempt (fun () -> f.DecodeSignature(fieldTypes, ())) "[0]")))
          if fields.Count > 0 then declaredFields.[key] <- fields) ()

let quote (s: string) =
  let text = StringBuilder("\"")
  for c in s do
    if c = '"' || c = '\\' then text.Append('\\').Append(c) |> ignore
    elif c < ' ' then text.AppendFormat("\\u{0:x4}", int c) |> ignore
    else text.Append(c) |> ignore
  text.Append('"').ToString()

let hasAttribute (attributes: IList<FSharpAttribute>) (name: string) =
  attempt (fun () -> attributes |> Seq.exists (fun a -> a.AttributeType.DisplayName = name)) false

let kindOf (e: FSharpEntity) =
  if e.IsFSharpModule then "module" elif e.IsFSharpAbbreviation || e.IsByRef then "abbreviation" elif e.IsMeasure then "measure"
  elif e.IsFSharpUnion then "union" elif e.IsFSharpRecord then "record" elif e.IsFSharpExceptionDeclaration then "exception"
  elif e.IsEnum then "enum" elif e.IsDelegate then "delegate" elif e.IsInterface then "interface" elif e.IsValueType then "struct" else "class"

let memberOf (holder: FSharpEntity) (own: IList<FSharpGenericParameter>) (m: FSharpMemberOrFunctionOrValue) : string option =
  attempt (fun () ->
    if m.IsEvent || not m.Accessibility.IsPublic || m.IsCompilerGenerated || m.IsPropertyGetterMethod || m.IsPropertySetterMethod
       || m.IsEventAddMethod || m.IsEventRemoveMethod then None
    else
      // A member F# adds to a type lists that type's parameters before its own: they are the type's, as in a member the type declares.
      let own =
        match (if m.IsExtensionMember then m.ApparentEnclosingEntity else None) with
        | Some extended -> m.GenericParameters |> Seq.truncate extended.GenericParameters.Count |> List<FSharpGenericParameter> :> IList<FSharpGenericParameter>
        | None -> own
      let listed = m.GenericParameters |> Seq.filter (fun p -> not (own |> Seq.exists (fun o -> o.Name = p.Name))) |> List<FSharpGenericParameter>
      let ty = typeOf own listed
      let kind = if m.IsConstructor then "c" elif m.IsProperty then "p" elif m.IsMember then "m" else "v"
      let parameter (p: FSharpParameter) =
        let flags = (if p.IsOutArg then 1 else 0) + (if p.IsOptionalArg then 2 else 0) + (if p.IsParamArrayArg then 4 else 0)
        if flags = 0 then string (ty p.Type) else sprintf "[%d,%d]" (ty p.Type) flags
      // A group that is one parameter of type unit takes nothing, as `()` written in a declaration does.
      let takesNothing (g: IList<FSharpParameter>) =
        g.Count = 1 && attempt (fun () -> let t = (if g.[0].Type.IsAbbreviation then g.[0].Type.StripAbbreviations() else g.[0].Type) in t.HasTypeDefinition && t.TypeDefinition.TryFullName = Some "Microsoft.FSharp.Core.Unit") false
      let groups = m.CurriedParameterGroups |> Seq.map (fun g -> if takesNothing g then "[]" else "[" + join (g |> Seq.map parameter) + "]")
      let extension = m.IsExtensionMember || hasAttribute m.Attributes "ExtensionAttribute"
      let flags = (if m.IsInstanceMember then 0 else 1) + (if extension then 2 else 0)
      let constraints =
        listed |> Seq.mapi (fun i p -> p.Constraints |> Seq.filter (fun c -> c.IsCoercesToConstraint) |> Seq.map (fun c -> sprintf "[%d,%d]" i (ty c.CoercesToTarget)))
        |> Seq.concat
      let extended =
        if not m.IsExtensionMember then "null"
        else
          match m.ApparentEnclosingEntity |> Option.bind keyOf |> Option.bind (fun key -> match indexOf.TryGetValue key with | true, i -> Some i | _ -> None) with
          | Some i -> string i
          | None -> "null"
      let solved = listed |> Seq.indexed |> Seq.filter (fun (_, p) -> p.IsSolveAtCompileTime) |> Seq.map (fst >> string)
      let required =
        listed |> Seq.collect (fun p -> p.Constraints |> Seq.filter (fun c -> c.IsMemberConstraint) |> Seq.map (fun c -> c.MemberConstraintData))
        |> Seq.map (fun c ->
          let shown = FSharp.Compiler.Syntax.PrettyNaming.ConvertValLogicalNameToDisplayNameCore c.MemberName
          let written = if shown <> c.MemberName then "(" + shown + ")" else shown
          sprintf "[[%s],%d,%d,[%s],%d]" (join (c.MemberSources |> Seq.map (ty >> string))) (str written) (if c.MemberIsStatic then 1 else 0)
            (join (c.MemberArgumentTypes |> Seq.map (ty >> string))) (ty c.MemberReturnType))
        |> Seq.distinct
      // A constructor is called by its type's name and gives a value of the type, however the type's language writes it.
      let built = keyOf holder |> Option.bind (fun key -> match indexOf.TryGetValue key with | true, i -> Some i | _ -> None)
      let name, result =
        match built with
        | Some i when m.IsConstructor -> holder.DisplayName, typeRef (sprintf "[1,%s]" (join (Seq.append [ string i ] (own |> Seq.mapi (fun at _ -> string (typeRef (sprintf "[2,%d]" at)))))))
        | _ -> m.DisplayNameCore, ty m.ReturnParameter.Type
      // The compiler shows an operator a .NET type declares in parentheses, and one F# declares without.
      let name = if name.Length > 2 && name.StartsWith "(" && name.EndsWith ")" then name.Substring(1, name.Length - 2).Trim() else name
      Some (sprintf "[%d,%s,%d,%d,[%s],%d,[%s],%s,[%s],[%s]]" (str name) (quote kind) flags listed.Count (join groups) result (join constraints) extended (join solved) (join required))) None

let rows = List<string>()
let mutable members = 0
for key in keys do
  let e = found.[key]
  let own = attempt (fun () -> e.GenericParameters) noParameters
  let ty = typeOf own noParameters
  let optional (value: int option) = match value with Some i -> string i | None -> "null"
  let baseType = attempt (fun () -> e.BaseType |> Option.map ty) None
  let abbreviated =
    if e.IsFSharpAbbreviation then Some (attempt (fun () -> ty e.AbbreviatedType) unread)
    // A reference to a value is read as the value's type is.
    elif e.IsByRef && own.Count > 0 then Some (typeRef (sprintf "[7,%d]" (typeRef "[2,0]")))
    else None
  let interfaces = attempt (fun () -> e.DeclaredInterfaces |> Seq.map (ty >> string) |> List.ofSeq) []
  let written = attempt (fun () -> e.MembersFunctionsAndValues |> Seq.choose (memberOf e own) |> Seq.distinct |> List.ofSeq) []
  members <- members + written.Length
  let listed =
    attempt (fun () ->
      if e.IsFSharpUnion then []
      else
        e.FSharpFields |> Seq.filter (fun f -> f.Accessibility.IsPublic && not f.IsCompilerGenerated)
        |> Seq.map (fun f -> f.Name, f.IsStatic, ty f.FieldType) |> List.ofSeq) []
  // A type F# wrote keeps its fields behind properties: only what the compiler lists is a field of it.
  let declared =
    match declaredFields.TryGetValue key with
    | true, fields when not (e.IsFSharp || e.IsEnum) -> List.ofSeq fields
    | _ -> []
  let fields =
    listed @ (declared |> List.filter (fun (name, _, _) -> not (listed |> List.exists (fun (other, _, _) -> other = name))))
    |> List.map (fun (name, isStatic, fieldType) -> sprintf "[%d,%d,%d]" (str name) (if isStatic then 1 else 0) fieldType)
  let cases =
    attempt (fun () -> e.UnionCases |> Seq.map (fun c -> sprintf "[%d,[%s]]" (str c.Name) (join (c.Fields |> Seq.map (fun f -> string (ty f.FieldType))))) |> List.ofSeq) []
  let flags =
    (if hasAttribute e.Attributes "AutoOpenAttribute" then 1 else 0) + (if hasAttribute e.Attributes "RequireQualifiedAccessAttribute" then 2 else 0)
    + (if sealedTypes.Contains key then 4 else 0)
    + (if attempt (fun () -> e.Assembly.SimpleName = "FSharp.Core") false then 8 else 0)
  let indexer =
    attempt (fun () ->
      e.Attributes |> Seq.tryFind (fun a -> a.AttributeType.DisplayName = "DefaultMemberAttribute")
      |> Option.map (fun a -> a.ConstructorArguments |> Seq.map (fun (_, v) -> str (string v)) |> Seq.head)) None
  let unmeasured =
    if hasAttribute e.Attributes "MeasureAnnotatedAbbreviationAttribute" then attempt (fun () -> Some (ty (e.AsType().ErasedType))) None else None
  rows.Add(sprintf "[%d,%d,%d,%s,%d,%d,%s,%s,[%s],[%s],[%s],[%s],%s,%s]" (str key) (str (attempt (fun () -> e.AccessPath) "")) (str e.DisplayName) (quote (kindOf e)) own.Count flags
             (optional baseType) (optional abbreviated) (join interfaces) (join written) (join fields) (join cases) (optional indexer) (optional unmeasured))

let writer = new StreamWriter(out, false, UTF8Encoding(false))
writer.NewLine <- "\n"
writer.WriteLine("{\"from\":[" + join (versions |> Seq.map quote) + "],")
writer.WriteLine("\"opened\":[" + join (opened |> Seq.map quote) + "],")
writer.WriteLine("\"short\":[" + join (short |> Seq.map (fun (name, path) -> sprintf "[%s,%s]" (quote name) (quote path))) + "],")
writer.WriteLine("\"strings\":[" + join (stringList |> Seq.map quote) + "],")
writer.WriteLine("\"types\":[" + join typeList + "],")
writer.WriteLine("\"entities\":[")
writer.WriteLine(String.Join(",\n", rows))
writer.WriteLine("]}")
writer.Close()
printfn "%s: %d entities, %d members, %d types, %d strings" out keys.Length members typeList.Count stringList.Count
