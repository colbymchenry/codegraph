/**
 * The generic part of Go's standard library, as its own declarations: what
 * these hand out can be the project's (`slices.Clone(stores)[0].Save()`,
 * `atomic.Pointer[Config].Load()`). Nothing else in it can name a project's
 * type, so a value from there has none of the project's methods.
 *
 * Each file is one package, led by its import path.
 */
export const GO_STD_LIBRARY: ReadonlyArray<readonly [path: string, source: string]> = [
  ['iter', `package iter
type Seq[V any] func(yield func(V) bool)
type Seq2[K, V any] func(yield func(K, V) bool)
func Pull[V any](seq Seq[V]) (next func() (V, bool), stop func())
func Pull2[K, V any](seq Seq2[K, V]) (next func() (K, V, bool), stop func())
`],
  ['slices', `package slices
import "iter"
func All[Slice ~[]E, E any](s Slice) iter.Seq2[int, E]
func AppendSeq[Slice ~[]E, E any](s Slice, seq iter.Seq[E]) Slice
func Backward[Slice ~[]E, E any](s Slice) iter.Seq2[int, E]
func Chunk[Slice ~[]E, E any](s Slice, n int) iter.Seq[Slice]
func Clip[S ~[]E, E any](s S) S
func Clone[S ~[]E, E any](s S) S
func Collect[E any](seq iter.Seq[E]) []E
func Compact[S ~[]E, E comparable](s S) S
func CompactFunc[S ~[]E, E any](s S, eq func(E, E) bool) S
func Concat[S ~[]E, E any](slices ...S) S
func Delete[S ~[]E, E any](s S, i, j int) S
func DeleteFunc[S ~[]E, E any](s S, del func(E) bool) S
func Grow[S ~[]E, E any](s S, n int) S
func Insert[S ~[]E, E any](s S, i int, v ...E) S
func Max[S ~[]E, E any](x S) E
func MaxFunc[S ~[]E, E any](x S, cmp func(a, b E) int) E
func Min[S ~[]E, E any](x S) E
func MinFunc[S ~[]E, E any](x S, cmp func(a, b E) int) E
func Repeat[S ~[]E, E any](x S, count int) S
func Replace[S ~[]E, E any](s S, i, j int, v ...E) S
func Sorted[E any](seq iter.Seq[E]) []E
func SortedFunc[E any](seq iter.Seq[E], cmp func(E, E) int) []E
func SortedStableFunc[E any](seq iter.Seq[E], cmp func(E, E) int) []E
func Values[Slice ~[]E, E any](s Slice) iter.Seq[E]
`],
  ['maps', `package maps
import "iter"
func All[Map ~map[K]V, K comparable, V any](m Map) iter.Seq2[K, V]
func Clone[M ~map[K]V, K comparable, V any](m M) M
func Collect[K comparable, V any](seq iter.Seq2[K, V]) map[K]V
func Keys[Map ~map[K]V, K comparable, V any](m Map) iter.Seq[K]
func Values[Map ~map[K]V, K comparable, V any](m Map) iter.Seq[V]
`],
  ['sync', `package sync
func OnceValue[T any](f func() T) func() T
func OnceValues[T1, T2 any](f func() (T1, T2)) func() (T1, T2)
`],
  ['sync/atomic', `package atomic
type Pointer[T any] struct{}
func (x *Pointer[T]) Load() *T
func (x *Pointer[T]) Swap(new *T) (old *T)
`],
  ['cmp', `package cmp
func Or[T comparable](vals ...T) T
`],
  ['errors', `package errors
func AsType[E error](err error) (E, bool)
`],
  ['reflect', `package reflect
func TypeAssert[T any](v Value) (T, bool)
`],
  ['database/sql', `package sql
type Null[T any] struct { V T; Valid bool }
`],
  ['unique', `package unique
type Handle[T comparable] struct{}
func (h Handle[T]) Value() T
func Make[T comparable](value T) Handle[T]
`],
  ['weak', `package weak
type Pointer[T any] struct{}
func (p Pointer[T]) Value() *T
func Make[T any](ptr *T) Pointer[T]
`],
  ['go.uber.org/atomic', `package atomic
type Pointer[T any] struct{}
func NewPointer[T any](v *T) *Pointer[T]
func (p *Pointer[T]) Load() *T
func (p *Pointer[T]) Swap(val *T) *T
`],
  ['golang.org/x/exp/maps', `package maps
func Keys[M ~map[K]V, K comparable, V any](m M) []K
func Values[M ~map[K]V, K comparable, V any](m M) []V
func Clone[M ~map[K]V, K comparable, V any](m M) M
`],
];
