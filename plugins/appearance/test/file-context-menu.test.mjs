import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const built = await build({
  entryPoints: [fileURLToPath(new URL('../src/client.tsx', import.meta.url))],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'],
});

class FileButton {
  constructor(path, scope, { produced = false, disabled = false, title = true, label,
    changed = false, descriptions = [{ path, hidden: true, inside: true }], text } = {}) {
    this.path = path;
    this.parentElement = scope;
    this.produced = produced;
    this.disabled = disabled;
    this.title = title;
    this.label = label;
    this.textContent = text ?? path.split(/[\\/]/u).at(-1);
    this.changed = changed;
    this.card = { contains: (element) => element.inside };
    this.descriptions = descriptions.map((description, index) => ({
      id: `_r_${index}_`, textContent: description.path, hidden: description.hidden, inside: description.inside,
    }));
    this.ownerDocument = { getElementById: (id) => this.descriptions.find((description) => description.id === id) ?? null };
    this.clicks = 0;
  }

  getAttribute(name) {
    if (name === 'title') return this.title ? this.path : null;
    if (name === 'aria-label') return this.label ?? (this.produced ? null : `打开 ${this.path}`);
    if (name === 'aria-describedby') return this.changed ? this.descriptions.map(description => description.id).join(' ') : null;
    return null;
  }

  closest(selector) {
    if (selector === 'button') return this;
    if (selector === '[data-changed-files]') return this.changed ? this.card : null;
    if (selector === '[data-produced-files-row="true"]') return this.produced ? this.parentElement : null;
    return null;
  }

  click() { this.clicks += 1; }
}

function fileMenu(path, { cwd, workingDirectory, workspaces, artifacts = [], visualizationContainer = false, recognized = true, nativeMenus = false, ...buttonOptions } = {}) {
  const body = {
    parentElement: null,
    matches: () => false,
    querySelectorAll: () => artifacts.map(({ url, source }) => ({
      dataset: { dshArtifactUrl: url, dshSourceFile: source },
    })),
  };
  const scope = visualizationContainer ? {
    parentElement: body,
    matches: (selector) => selector === '[data-dsh-visualization-output], [data-dsh-artifact-content="visualization"]',
    querySelectorAll: body.querySelectorAll,
  } : body;
  const button = new FileButton(path, scope, buttonOptions);
  // File links can be right-clicked on the icon/text nested in the official button.
  const context = { target: { closest: (selector) => button.closest(selector) } };
  const module = { exports: {} };
  runInNewContext(built.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: (id) => id === '@deepseek-ai/dsh-client-ui-primitives' ? { Switch: () => null } : createRequire(import.meta.url)(id),
    URL,
    HTMLButtonElement: FileButton,
    document: { body, baseURI: 'http://127.0.0.1:57841/' },
    navigator: { platform: 'Win32' },
  });
  const contributions = [];
  const ctx = {
    get: (name) => name === 'contextMenus' && nativeMenus ? {} : name === 'workspaces' ? workspaces : name === 'sessions' ? {
      list: { getSnapshot: () => ({ current: 'session', byId: { session: { cwd, projectionValues: { workingDirectory } } } }) },
    } : undefined,
    desktopContextMenu: { register: (contribution) => {
      contributions.push(contribution);
      return () => {};
    } },
    effect: () => {},
    inject: (_names, callback) => callback({ ...ctx, effect: (setup) => setup() }),
    configForms: { get: () => ({}) },
    slots: { inject: () => {} },
  };
  module.exports.apply(ctx);
  const open = contributions.find((entry) => entry.id === 'appearance.open-file');
  assert.ok(open);
  assert.equal(open.when(context), recognized);
  return { open, context, button, contributions };
}

test('official menus own file actions when available', () => {
  const { contributions, context } = fileMenu('E:\\workspace\\page.html', { nativeMenus: true, recognized: false });
  assert.ok(contributions.length > 0);
  for (const entry of contributions) assert.equal(entry.when(context), false);
  assert.equal(contributions.find(entry => entry.linkURL).linkURL(context), '');
});

test('environment-aware clients never guess local paths from DOM labels while official menus reload', async () => {
  for (const path of ['/remote/page.html', 'C:\\work\\page.html', 'page.html']) {
    const workspaces = { environments: {} };
    const { open, context, contributions, button } = fileMenu(path, {
      workspaces, cwd: 'C:\\work', recognized: false,
      artifacts: [{ source: path, url: 'http://127.0.0.1:57841/page.html' }],
    });
    for (const entry of contributions) assert.equal(entry.when(context), false);
    assert.equal(open.linkURL(context), '');
    for (const entry of contributions) await entry.onSelect(context);
    assert.equal(button.clicks, 0);
  }
});

test('a pending legacy action stops when the environment service comes online', async () => {
  const workspaces = {};
  const { open, context, button, contributions } = fileMenu('C:\\work\\page.html', { workspaces });
  assert.equal(open.linkURL(context), 'file:///C:/work/page.html');
  workspaces.environments = {};
  for (const entry of contributions) await entry.onSelect(context);
  assert.equal(button.clicks, 0);
  assert.equal(open.linkURL(context), '');
});

test('legacy file paths prefer the current session directory over its original cwd', () => {
  const cwd = 'C:\\old';
  const path = './web/page.html';
  const projected = fileMenu(path, { cwd, workingDirectory: 'D:\\current' });
  assert.equal(projected.open.linkURL(projected.context), 'file:///D:/current/web/page.html');
  const fallback = fileMenu(path, { cwd, workingDirectory: null });
  assert.equal(fallback.open.linkURL(fallback.context), 'file:///C:/old/web/page.html');
  const uri = fileMenu('https://example.com/page.html', { cwd });
  assert.equal(uri.contributions.find(entry => entry.id === 'appearance.reveal-file').when(uri.context), false);
});

test('ordinary HTML file links expose the original local file URL for browser menus', () => {
  const cases = [
    ['E:\\项目 文件\\播放器 #100%.html', undefined,
      'file:///E:/%E9%A1%B9%E7%9B%AE%20%E6%96%87%E4%BB%B6/%E6%92%AD%E6%94%BE%E5%99%A8%20%23100%25.html'],
    ['player.HTM', 'C:\\workspace\\web pages', 'file:///C:/workspace/web%20pages/player.HTM'],
    ['../player.xhtml', 'E:\\workspace\\pages', 'file:///E:/workspace/player.xhtml'],
    ['/home/user/web pages/player #100%.html', undefined,
      'file:///home/user/web%20pages/player%20%23100%25.html'],
    ['/tmp/name\\with-backslash.html', undefined, 'file:///tmp/name%5Cwith-backslash.html'],
  ];
  for (const [path, cwd, expected] of cases) {
    for (const produced of [false, true]) {
      const { open, context } = fileMenu(path, { cwd, produced });
      assert.equal(open.linkURL(context), expected, `${path}, produced=${produced}`);
    }
  }
});

test('files without browser targets retain only their ordinary file actions', () => {
  for (const [path, cwd] of [
    ['C:\\workspace\\notes.md'],
    ['/tmp/image.png'],
    ['C:\\workspace\\player.html.txt'],
    ['player.html'],
    ['C:player.html'],
    ['\\\\server\\share\\player.html'],
    ['//server/share/player.html'],
    ['https://example.com/player.html'],
    ['https://example.com/player.html', 'C:\\workspace'],
    ['file:///C:/workspace/player.html', 'C:\\workspace'],
    ['C:player.html', 'C:\\workspace'],
  ]) {
    const { open, context } = fileMenu(path, { cwd });
    assert.equal(open.linkURL(context), '', path);
  }
});

test('ordinary HTML stays local when an unrelated visualization is displayed beside it', () => {
  const artifactURL = 'http://127.0.0.1:57841/api/dsh-visualize/artifacts/session/id/index.html';
  for (const visualizationContainer of [false, true]) {
    for (const source of ['C:\\workspace\\b.html', 'C:\\different-folder\\a.html']) {
      const { open, context } = fileMenu('C:\\workspace\\a.html', {
        visualizationContainer,
        artifacts: [{ url: artifactURL, source }],
      });
      assert.equal(open.linkURL(context), 'file:///C:/workspace/a.html');
    }
  }
});

test('published visualization URLs keep their precedence when their source matches the clicked file', () => {
  const artifactURL = 'http://127.0.0.1:57841/api/dsh-visualize/artifacts/session/id/index.html';
  for (const source of ['C:\\workspace\\b.html', 'b.html']) {
    const { open, context } = fileMenu('C:\\workspace\\b.html', {
      artifacts: [{ url: artifactURL, source }],
    });
    assert.equal(open.linkURL(context), artifactURL);
  }
});

test('a visualization without source metadata is used only within its own visualization container', () => {
  const artifactURL = 'http://127.0.0.1:57841/api/dsh-visualize/artifacts/session/id/index.html';
  for (const visualizationContainer of [false, true]) {
    const { open, context } = fileMenu('C:\\workspace\\a.html', {
      visualizationContainer,
      artifacts: [{ url: artifactURL }],
    });
    assert.equal(open.linkURL(context), visualizationContainer ? artifactURL : 'file:///C:/workspace/a.html');
  }
});

test('Open File still invokes the official file button and preserves its disabled state', () => {
  const { open, context, button } = fileMenu('C:\\workspace\\player.html', { title: false });
  assert.equal(open.enabled(context), true);
  assert.equal(open.linkURL(context), 'file:///C:/workspace/player.html');
  open.onSelect(context);
  assert.equal(button.clicks, 1);
  button.disabled = true;
  assert.equal(open.enabled(context), false);
});

test('rc.1 inline file mentions retain file and browser actions in Chinese and English', () => {
  const path = 'E:\\项目文件\\deepseek鲸鱼娘\\视频无缝循环播放器.html';
  const expected = 'file:///E:/%E9%A1%B9%E7%9B%AE%E6%96%87%E4%BB%B6/deepseek%E9%B2%B8%E9%B1%BC%E5%A8%98/%E8%A7%86%E9%A2%91%E6%97%A0%E7%BC%9D%E5%BE%AA%E7%8E%AF%E6%92%AD%E6%94%BE%E5%99%A8.html';
  for (const label of [`在侧边栏打开 ${path}`, `Open ${path} in sidebar`]) {
    for (const title of [true, false]) {
      const { open, context, button } = fileMenu(path, { label, title });
      assert.equal(open.linkURL(context), expected);
      open.onSelect(context);
      assert.equal(button.clicks, 1);
      button.disabled = true;
      assert.equal(open.enabled(context), false);
    }
  }
});

test('sidebar labels resolve relative files and keep matching visualization URLs', () => {
  const path = 'sub folder/player #100%.html';
  const cwd = 'C:\\workspace';
  const artifactURL = 'http://127.0.0.1:57841/api/dsh-visualize/artifacts/session/id/index.html';
  for (const label of [`在侧边栏打开 ${path}`, `Open ${path} in sidebar`]) {
    const local = fileMenu(path, { cwd, label, title: false });
    assert.equal(local.open.linkURL(local.context), 'file:///C:/workspace/sub%20folder/player%20%23100%25.html');
    const artifact = fileMenu(path, { cwd, label, title: false, artifacts: [{ url: artifactURL, source: path }] });
    assert.equal(artifact.open.linkURL(artifact.context), artifactURL);
  }
});

test('changed-file cards and rows use the described full path instead of captions and counts', () => {
  for (const [path, cwd, expected] of [
    ['/Users/xiao/DeepSeekHarness/大肥鱼小基地/index.html', undefined,
      'file:///Users/xiao/DeepSeekHarness/%E5%A4%A7%E8%82%A5%E9%B1%BC%E5%B0%8F%E5%9F%BA%E5%9C%B0/index.html'],
    ['C:\\project\\web pages\\preview #100%.HTM', undefined,
      'file:///C:/project/web%20pages/preview%20%23100%25.HTM'],
    ['sub/index.xhtml', '/workspace', 'file:///workspace/sub/index.xhtml'],
  ]) {
    for (const label of ['查看 index.html 的改动', 'View changes to index.html']) {
      const { open, context, button } = fileMenu(path, { cwd, changed: true, title: false,
        label, text: '已编辑 index.html +540 −0 预览' });
      assert.equal(open.linkURL(context), expected);
      open.onSelect(context);
      assert.equal(button.clicks, 1);
      button.disabled = true;
      assert.equal(open.enabled(context), false);
    }
  }
});

test('changed-file group headers and missing, external or ambiguous descriptions stay inert', () => {
  for (const descriptions of [
    [],
    [{ path: '/tmp/index.html', hidden: false, inside: true }],
    [{ path: '/tmp/index.html', hidden: true, inside: false }],
    [{ path: '', hidden: true, inside: true }],
    [{ path: '/tmp/a.html', hidden: true, inside: true }, { path: '/tmp/b.html', hidden: true, inside: true }],
  ]) {
    const { open, context } = fileMenu('/tmp/index.html', { changed: true, descriptions,
      label: '查看改动', text: '已编辑 2 个文件 +540 −0', recognized: false });
    assert.equal(open.linkURL(context), '');
  }
});

test('changed non-web files retain the official opener without browser actions', () => {
  for (const path of ['/tmp/index.html.txt', '/tmp/code.ts', '/tmp/image.png']) {
    const { open, context, button } = fileMenu(path, { changed: true, title: false,
      label: 'View changes to index.html', text: 'Edited index.html +540 −0' });
    assert.equal(open.linkURL(context), '');
    open.onSelect(context);
    assert.equal(button.clicks, 1);
  }
});
