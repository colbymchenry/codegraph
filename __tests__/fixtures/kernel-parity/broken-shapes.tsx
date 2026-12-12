import React, { useCallback, useState } from 'react';
import styled from 'styled-components';
import { Button } from './Button';

export const Wrapper = styled.div<{ open: boolean }>`
  color: ${(p) => color(p)};
`;

export const Memo = React.memo(function Inner(props: Props) {
  return <div>{format(props.value}</div>;
});

/** A list with broken children. */
export function List({ items }: Props) {
  const [open, setOpen] = useState(false);
  const onToggle = useCallback(() => setOpen(!open), [open]);
  return (
    <ul className="list" onClick={onToggle}>
      {items.map((item) => <Item key={item.id} value= />)}
      <Foo.>{label}</Foo.>
      <span>{render(open)}
    </ul>
  );
}

export const Card = (p: CardProps) => <section title={p.title}><Button onPress={p.onPress} /></section>;

function Broken() {
  return <div className="x"><span>{compute()}</div>;
}

export default List;
