/**
 * Project persistence boundary shared by the editor and future sync adapters.
 *
 * The editor currently has three local persistence targets:
 * - Electron's file/recovery services for desktop builds.
 * - A browser draft and downloaded .ofmp files for WebView/browser builds.
 * - Android's IndexedDB project library for device saves and imports.
 *
 * Keep project serialization in the caller. A remote collaboration adapter can
 * later wrap this repository without teaching editing tools about networking.
 */
export class ProjectRepository {
  constructor({ getDesktop = () => globalThis.desktop, getStorage = () => globalThis.localStorage,
    getDeviceStore = () => null, saveFile }) {
    this.getDesktop = getDesktop;
    this.getStorage = getStorage;
    this.getDeviceStore = getDeviceStore;
    this.saveFile = saveFile;
  }

  get desktop() {
    return this.getDesktop?.() || null;
  }

  get supportsDesktopRecovery() {
    return typeof this.desktop?.recover === 'function';
  }

  get deviceStore() {
    return this.getDeviceStore?.() || null;
  }

  listDeviceProjects() {
    const store = this.deviceStore;
    if (typeof store?.listProjects !== 'function') throw Error('当前环境不支持设备存档');
    return store.listProjects();
  }

  readDeviceProject(id) {
    const store = this.deviceStore;
    if (typeof store?.readProject !== 'function') throw Error('当前环境不支持设备存档');
    return store.readProject(id);
  }

  saveDeviceProject(project, data, thumbnail = '') {
    const store = this.deviceStore;
    if (typeof store?.saveProject !== 'function') throw Error('当前环境不支持设备存档');
    return store.saveProject(project, data, thumbnail);
  }

  saveProject({ name, data, saveAs = false, projectId = null }) {
    const desktop = this.desktop;
    if (typeof desktop?.saveProject === 'function')
      return desktop.saveProject(name, data, saveAs, projectId);
    if (typeof this.saveFile !== 'function') throw Error('当前环境无法保存项目文件');
    return this.saveFile(name, data);
  }

  autosave(data) {
    const desktop = this.desktop;
    if (typeof desktop?.autosave === 'function') return desktop.autosave(data);
    this.writeBrowserDraft(data);
    return Promise.resolve({ savedToProject: false });
  }

  recover() {
    const desktop = this.desktop;
    if (typeof desktop?.recover === 'function') return desktop.recover();
    const data = this.readBrowserDraft();
    return Promise.resolve(data ? { data, time: 0, path: '' } : null);
  }

  readBrowserDraft() {
    try {
      return this.getStorage?.()?.getItem('ofmp.recovery') || null;
    } catch {
      return null;
    }
  }

  hasBrowserDraft() {
    return !!this.readBrowserDraft();
  }

  writeBrowserDraft(data) {
    this.getStorage?.()?.setItem('ofmp.recovery', data);
  }
}
