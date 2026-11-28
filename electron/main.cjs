/* Electron 主进程：把 dist 目录经自定义协议喂给页面（本地 JSON 的 fetch 在
 * file:// 下会被浏览器拦掉）、向渲染进程提供只读的存档文件桥，并按游戏分别
 * 记住存档目录 / 档位 / 自动跟随。绝不回写存档。 */
const { app, BrowserWindow, Menu, dialog, ipcMain, protocol } = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

/** 打包后的 dist 目录；开发模式下不走这个协议。 */
const distDir = path.join(__dirname, '..', 'dist');
const configPath = () => path.join(app.getPath('userData'), 'desktop-config.json');

/** 两个桌面版本共用这份主进程：完整版进网站首页，解析版进存档解析首页。
 *  入口由 electron-builder 的 extraMetadata.mxzyEntry 在打包时写入 package.json。 */
const PACKAGE = require('../package.json');
const ENTRY_FILE = PACKAGE.mxzyEntry === 'index.html' ? 'index.html' : 'desktop.html';
/** 只有解析版才有 File 菜单的存档操作与桌面存档桥。 */
const IS_PARSER = ENTRY_FILE === 'desktop.html';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

const KEYS = {
  main: { dir: 'saveDir', auto: 'autoFollow', selected: 'selectedName' },
  sweet: { dir: 'sweetSaveDir', auto: 'sweetAutoFollow', selected: 'sweetSelectedName' },
};
const SAVE_PATTERN = { main: /\.sa2$/i, sweet: /\.(sav|bak)$/i };

// 必须在 app.whenReady 之前声明为标准协议，相对路径与 fetch 才会正常解析。
protocol.registerSchemesAsPrivileged([
  { scheme: 'mxzy', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true } },
]);

let mainWindow = null;
let watcher = null;
let notifyTimer = null;

const normalizeSite = (site) => (site === 'sweet' ? 'sweet' : 'main');

function configForSite(cfg, site) {
  const key = KEYS[normalizeSite(site)];
  return {
    saveDir: typeof cfg[key.dir] === 'string' ? cfg[key.dir] : '',
    autoFollow: Boolean(cfg[key.auto]),
    selectedName: typeof cfg[key.selected] === 'string' ? cfg[key.selected] : '',
  };
}

async function readConfig() {
  try {
    const raw = await fs.readFile(configPath(), 'utf8');
    const cfg = JSON.parse(raw);
    return {
      site: normalizeSite(cfg.site),
      saveDir: typeof cfg.saveDir === 'string' ? cfg.saveDir : '',
      sweetSaveDir: typeof cfg.sweetSaveDir === 'string' ? cfg.sweetSaveDir : '',
      autoFollow: Boolean(cfg.autoFollow),
      sweetAutoFollow: Boolean(cfg.sweetAutoFollow),
      selectedName: typeof cfg.selectedName === 'string' ? cfg.selectedName : '',
      sweetSelectedName: typeof cfg.sweetSelectedName === 'string' ? cfg.sweetSelectedName : '',
    };
  } catch {
    return {
      site: 'main', saveDir: '', sweetSaveDir: '', autoFollow: false, sweetAutoFollow: false,
      selectedName: '', sweetSelectedName: '',
    };
  }
}

async function writeConfig(patch) {
  const next = { ...(await readConfig()), ...patch };
  await fs.mkdir(path.dirname(configPath()), { recursive: true });
  await fs.writeFile(configPath(), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

async function stateFor(site) {
  const cfg = await readConfig();
  const view = configForSite(cfg, site);
  return {
    ...view,
    saves: await listSaves(view.saveDir, site),
  };
}

async function listSaves(dir, site = 'main') {
  if (!dir) return [];
  try {
    const pattern = SAVE_PATTERN[normalizeSite(site)];
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      // .mem 是游戏内存镜像、不是存档，别让用户误读。
      if (!entry.isFile() || !pattern.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const stat = await fs.stat(full);
      files.push({ name: entry.name, path: full, mtime: stat.mtimeMs, size: stat.size });
    }
    files.sort((a, b) => b.mtime - a.mtime);
    return files;
  } catch {
    return [];
  }
}

/** 游戏跑着的时候 Auto 存档可能正在被写：读前后各 stat 一次，大小 / 修改时间
 *  不一致就等一下重读，避免把半截文件交给解析器。只读，绝不写回。 */
async function readSaveStable(filePath) {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = await fs.stat(filePath);
    const buffer = await fs.readFile(filePath);
    const after = await fs.stat(filePath);
    last = buffer;
    if (before.size === after.size && before.mtimeMs === after.mtimeMs && buffer.length === before.size) {
      return buffer;
    }
    await new Promise((resolve) => setTimeout(resolve, 90));
  }
  return last;
}

function sendState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  void (async () => {
    const cfg = await readConfig();
    const site = cfg.site;
    const view = configForSite(cfg, site);
    mainWindow.webContents.send('desktop:state', {
      ...view,
      site,
      saves: await listSaves(view.saveDir, site),
    });
  })();
}

function stopWatch() {
  if (notifyTimer) { clearTimeout(notifyTimer); notifyTimer = null; }
  if (watcher) { watcher.close(); watcher = null; }
}

function startWatch(dir) {
  stopWatch();
  if (!dir) return;
  try {
    watcher = fsSync.watch(dir, { persistent: false }, () => {
      if (notifyTimer) clearTimeout(notifyTimer);
      notifyTimer = setTimeout(sendState, 350);
    });
    watcher.on('error', () => stopWatch());
  } catch {
    stopWatch();
  }
}

function registerProtocol() {
  protocol.handle('mxzy', async (request) => {
    const url = new URL(request.url);
    let pathname = decodeURIComponent(url.pathname);
    if (!pathname || pathname === '/') pathname = `/${ENTRY_FILE}`;
    const full = path.join(distDir, pathname);
    if (!full.startsWith(distDir)) {
      return new Response('Forbidden', { status: 403 });
    }
    try {
      const buffer = await fs.readFile(full);
      const type = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
      return new Response(buffer, { status: 200, headers: { 'content-type': type } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

/** 原生 File 菜单：打开存档走系统文件框，读到字节后推给渲染层，
 *  和目录里点「读取当前游戏状态」共用同一条 feedSave 通道。 */
async function openSaveFromFile(pickedPath) {
  const cfg = await readConfig();
  const site = cfg.site;
  let filePath = pickedPath;
  if (!filePath) {
    const view = configForSite(cfg, site);
    const isSweet = site === 'sweet';
    const result = await dialog.showOpenDialog(mainWindow, {
      title: isSweet ? '打开存档（.sav）' : '打开存档（.sa2）',
      defaultPath: view.saveDir || undefined,
      filters: [
        { name: isSweet ? '甜蜜乐章存档' : '明星志愿3 存档', extensions: isSweet ? ['sav', 'bak'] : ['sa2'] },
        { name: '所有文件', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths.length) return false;
    filePath = result.filePaths[0];
  }
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new Error('存档路径无效');
  }
  const buffer = await readSaveStable(filePath);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:openSaveResult', {
      name: path.basename(filePath),
      path: filePath,
      bytes: new Uint8Array(buffer),
    });
  }
  return true;
}

function requestReload() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:reloadRequest');
  }
}

function registerMenu() {
  // 完整版就是网站本身，没有桌面存档桥；只给解析版挂存档菜单项。
  const fileMenu = IS_PARSER ? [
    { label: '打开存档…', accelerator: 'CmdOrCtrl+O', click: () => { void openSaveFromFile(); } },
    { label: '重新载入当前存档', accelerator: 'CmdOrCtrl+R', click: () => { requestReload(); } },
    { type: 'separator' },
    { role: 'quit' },
  ] : [{ role: 'quit' }];

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: fileMenu,
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' }, { role: 'togglefullscreen' },
      ],
    },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] },
    { label: 'Help', submenu: [{ role: 'about' }] },
  ]));
}

function registerIpc() {
  ipcMain.handle('desktop:getState', async (_event, site) => stateFor(normalizeSite(site)));

  ipcMain.handle('desktop:chooseDir', async (_event, site) => {
    const target = normalizeSite(site);
    const key = KEYS[target];
    const cfg = await readConfig();
    const current = cfg[key.dir];
    const isSweet = target === 'sweet';
    const result = await dialog.showOpenDialog(mainWindow, {
      title: isSweet ? '选择甜蜜乐章的 Save 存档目录' : '选择明星志愿3 的 Save2 存档目录',
      defaultPath: current || undefined,
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const next = await writeConfig({ [key.dir]: result.filePaths[0], [key.selected]: '' });
    if (cfg.site === target) startWatch(configForSite(next, target).saveDir);
    return stateFor(target);
  });

  ipcMain.handle('desktop:setAutoFollow', async (_event, enabled, site) => {
    const key = KEYS[normalizeSite(site)];
    const cfg = await writeConfig({ [key.auto]: Boolean(enabled) });
    return Boolean(cfg[key.auto]);
  });

  ipcMain.handle('desktop:setSelected', async (_event, name, site) => {
    const key = KEYS[normalizeSite(site)];
    const cfg = await writeConfig({ [key.selected]: typeof name === 'string' ? name : '' });
    return cfg[key.selected];
  });

  ipcMain.handle('desktop:setSite', async (_event, site) => {
    const target = normalizeSite(site);
    const cfg = await writeConfig({ site: target });
    startWatch(configForSite(cfg, target).saveDir);
    return target;
  });

  ipcMain.handle('desktop:refresh', async (_event, site) => stateFor(normalizeSite(site)));

  ipcMain.handle('desktop:readSave', async (_event, filePath) => {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
      throw new Error('存档路径无效');
    }
    const buffer = await readSaveStable(filePath);
    // Buffer 经结构化克隆到渲染进程后是 Uint8Array，前端转 ArrayBuffer 解析。
    return new Uint8Array(buffer);
  });

  // 目录里点档位/自动跟随走 readSave；这里只服务 File 菜单的程序化入口，
  // 便于回归脚本不弹系统对话框也能触发同一条打开链路。
  ipcMain.handle('desktop:openSave', async (_event, filePath) => openSaveFromFile(filePath));
  ipcMain.handle('desktop:requestReload', async () => { requestReload(); return true; });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    title: IS_PARSER ? '明星志愿3 · 存档解析' : '明星志愿3 · 攻略助手',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const devUrl = process.env.MXZY_DESKTOP_DEV_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    await mainWindow.loadURL(`mxzy://local/${ENTRY_FILE}`);
  }

  mainWindow.on('closed', () => {
    stopWatch();
    mainWindow = null;
  });
}

// 实测/排障用：MXZY_DESKTOP_DEBUG=9223 时开远程调试端口，不影响正常启动。
if (process.env.MXZY_DESKTOP_DEBUG) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.MXZY_DESKTOP_DEBUG);
}

app.whenReady().then(async () => {
  registerProtocol();
  registerIpc();
  registerMenu();
  await createWindow();
  const cfg = await readConfig();
  startWatch(configForSite(cfg, cfg.site).saveDir);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
