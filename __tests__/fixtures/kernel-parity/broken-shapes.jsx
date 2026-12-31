import React from 'react';
import { connect } from 'react-redux';
import Header from './Header';

const Row = ({ item, onSelect }) => (
  <li onClick={() => onSelect(item.id)}>{item.label}</li>
);

export function Table({ rows, onSelect }) {
  const handleSelect = React.useCallback((id) => onSelect(id), [onSelect]);
  return (
    <table>
      <Header title= />
      {rows.map((r) => <Row key={r.id} item={r} onSelect={handleSelect} />)}
      <tr><td>{format(rows.length}</td></tr>
    </table>
  );
}

const Panel = (props) => <div className="panel"><span>{props.children}</div>;

function mapState(state) {
  return { rows: select(state) };
}

export default connect(mapState)(function Connected(props) {
  return <Table rows={props.rows} onSelect={props.select} />;
});
