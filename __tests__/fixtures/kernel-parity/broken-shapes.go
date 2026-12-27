package shapes

import (
	"context"
	"fmt"

	"github.com/example/store"
)

import "errors"

// MaxItems bounds a batch.
const MaxItems = 10

// Group of limits.
const (
	// Retries is how often a call is tried again.
	Retries = 3
	Timeout =
	Backoff, Jitter = 1, 2
)

var (
	ErrClosed = errors.New("closed")
	Registry  = map[string]Handler{"run": runTask, "stop": }
	pending   = store.New(1 2)
)

// Handler handles a task.
type Handler func(context.Context) error

// Server serves the tasks.
type Server struct {
	*store.Base
	fmt.Stringer
	tasks  []Task
	handle Handler
	next   *Server
	limit  int
	broken
}

// Task is one unit of work.
type Task interface {
	Run(ctx context.Context) (*Result, error)
	Name() string
	fmt.Stringer
	Cancel(,)
	~int | float64
}

type Result struct{ Value int }

type Alias = store.Event

type Chan <-chan Result

// Run runs every task.
func (s *Server) Run(ctx context.Context) error {
	for _, t := range s.tasks {
		if _, err := t.Run(ctx; err != nil {
			return err
		}
	}
	s.handle(ctx)
	s.next.Run(ctx)
	go s.watch(runTask)
	return nil
}

func (s *Server) watch(h Handler) {
	s.handle = h
	h = runTask
	Registry["x"] = s.Run
	New().Start()
	new(Server).Run(nil)
	make(store.Set).Add(1)
	s.next.handle.Call()
}

func (s *Server Close() error {
	return ErrClosed
}

func New() *Server {
	return &Server{handle: runTask, limit: MaxItems}
}

func runTask(ctx context.Context) error {
	r := Result{Value: Retries}
	fmt.Println(r, MaxItems,,)
	return nil
}

func broken( {
	runTask(nil)
}

func noBody(x int) int

func (Server) Start() { pending.Flush() }

func generic[T any](x T) T { return x }

type List[T any] struct{ items []T }

type Set[T comparable] = map[T]struct{}

func main() {
	generic[int](1)
	(*Server)(nil).Run(nil)
	x := List[int]{}
	_ = x
	v := MaxItems
	{
		runTask(nil)
	}
	_ = v
}
