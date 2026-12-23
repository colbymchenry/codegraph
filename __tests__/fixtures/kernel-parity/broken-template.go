package {{.Package}}

import (
	"fmt"
	"{{.Module}}/internal/{{.Name}}"
)

// {{.Type}} is generated.
type {{.Type}} struct {
	{{range .Fields}}{{.Name}} {{.Type}}
	{{end}}
}

// New{{.Type}} makes one.
func New{{.Type}}() *{{.Type}} {
	return &{{.Type}}{}
}

func (x *{{.Type}}) String() string {
	return fmt.Sprintf("%v", x)
}

{{if .WithMain}}
func main() {
	v := New{{.Type}}()
	fmt.Println(v.String())
	{{.Name}}.Run(v)
}
{{end}}

func helper() { fmt.Println("helper") }
