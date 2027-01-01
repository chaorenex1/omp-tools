// One JSON request per subprocess keeps node addresses tied to their original source.
let phase = 'load';
try {
  const { op, source, language, path = [], pattern, captures, single } = await Bun.stdin.json();
  const { parse } = await import('./omp-ast/index.js');
  const tree = parse(source, language);
  const root = tree.root();
  phase = 'query';

  function address(node) {
    const indexes = [];
    for (let parent; (parent = node.parent()); node = parent) {
      const id = node.id();
      const index = parent.children().findIndex(child => child.id() === id);
      if (index === -1) throw new Error('Cannot locate a node within its AST');
      indexes.push(index);
    }
    return indexes.reverse();
  }

  function describe(node, path = address(node)) {
    return { path, kind: node.kind(), range: tree.range(node), named: node.isNamed(), leaf: node.isLeaf() };
  }

  const target = path.reduce((node, index) => node.child(index), root);
  let result;
  switch (op) {
    case 'root':
      result = { node: describe(root, []), errors: tree.hasErrors() };
      break;
    case 'errors':
      result = tree.hasErrors();
      break;
    case 'node':
      result = describe(target, path);
      break;
    case 'children':
      result = target.children().map((node, index) => describe(node, [...path, index]));
      break;
    case 'find': {
      const first = single ? target.find(pattern) : null;
      const matches = single ? first ? [first] : [] : target.findAll(pattern);
      result = matches.map(node => ({
        ...describe(node),
        captures: Object.fromEntries(Object.entries(captures).map(([name, multi]) => {
          if (multi) return [name, node.getMultipleMatches(name).map(match => describe(match))];
          const match = node.getMatch(name);
          return [name, match && describe(match)];
        })),
      }));
      break;
    }
    default:
      throw new Error(`Unknown AST bridge operation: ${op}`);
  }
  console.log(JSON.stringify({ result }));
} catch (error) {
  console.log(JSON.stringify({ phase, code: error.code, error: error.message ?? String(error) }));
}
