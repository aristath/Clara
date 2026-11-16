// Keep Node's normal warning handling, except for this one SQLite notice.
const sqliteNotice = 'SQLite is an experimental feature and might change at any time';
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, type, ...rest) {
  const message = warning instanceof Error ? warning.message : warning;
  const name = warning instanceof Error ? warning.name : typeof type === 'object' && type !== null ? type.type : type;
  if (name === 'ExperimentalWarning' && message === sqliteNotice) return;
  return emitWarning.call(this, warning, type, ...rest);
};

// Cover extension subprocesses and worker threads as well as this process.
const preload = `--import=${import.meta.url}`;
if (!process.execArgv.includes(preload)) process.execArgv.push(preload);
if (!(process.env.NODE_OPTIONS ?? '').includes(preload)) {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ');
}
