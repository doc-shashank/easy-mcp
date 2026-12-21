'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const WIN32_MODERN_PICKER_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$initDir = $env:EASY_MCP_PICK_INIT
$f = New-Object System.Windows.Forms.Form
$f.TopMost = $true
$f.StartPosition = 'CenterScreen'
$f.FormBorderStyle = 'None'
$f.Width = 1
$f.Height = 1
$f.Opacity = 0
$f.ShowInTaskbar = $true
$f.Text = 'Select project folder'
$f.Show()
$f.Activate()
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class EasyMcpModernFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialogRCW {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] uint Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int alignment);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);

  public static string Pick(IntPtr owner, string title, string initialDir, out bool cancelled) {
    cancelled = false;
    var dlg = (IFileDialog)new FileOpenDialogRCW();
    try {
      uint opts;
      dlg.GetOptions(out opts);
      dlg.SetOptions(opts | 0x00000020u | 0x00000040u | 0x00000008u | 0x00000800u);
      dlg.SetTitle(title);
      if (!string.IsNullOrEmpty(initialDir) && System.IO.Directory.Exists(initialDir)) {
        Guid iid = typeof(IShellItem).GUID;
        IShellItem initItem;
        if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out initItem) == 0 && initItem != null) {
          try { dlg.SetFolder(initItem); } finally { Marshal.ReleaseComObject(initItem); }
        }
      }
      uint hr = dlg.Show(owner);
      if (hr == 0x800704C7u) { cancelled = true; return null; }
      if (hr != 0u) Marshal.ThrowExceptionForHR((int)hr);
      IShellItem result;
      dlg.GetResult(out result);
      try {
        string path;
        result.GetDisplayName(0x80058000u, out path);
        return path;
      } finally {
        Marshal.ReleaseComObject(result);
      }
    } finally {
      Marshal.ReleaseComObject(dlg);
    }
  }
}
'@
  $cancelled = $false
  $picked = [EasyMcpModernFolderPicker]::Pick($f.Handle, 'Select project folder', $initDir, [ref]$cancelled)
  if ($cancelled) { exit 2 }
  if ($picked) { [Console]::Out.Write($picked); exit 0 }
  exit 2
} catch {
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = 'Select project folder'
  $d.ShowNewFolderButton = $true
  if ($initDir -and (Test-Path -LiteralPath $initDir)) { $d.SelectedPath = $initDir }
  try {
    if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) {
      [Console]::Out.Write($d.SelectedPath)
      exit 0
    } else {
      exit 2
    }
  } finally {
    $d.Dispose()
  }
} finally {
  $f.Close()
  $f.Dispose()
}
`;

const WIN32_MODERN_FILE_PICKER_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$initDir = $env:EASY_MCP_PICK_INIT
$f = New-Object System.Windows.Forms.Form
$f.TopMost = $true
$f.StartPosition = 'CenterScreen'
$f.FormBorderStyle = 'None'
$f.Width = 1
$f.Height = 1
$f.Opacity = 0
$f.ShowInTaskbar = $true
$f.Text = 'Select CLI executable'
$f.Show()
$f.Activate()
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class EasyMcpModernFilePicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialogRCW {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] uint Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int alignment);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);

  public static string Pick(IntPtr owner, string title, string initialDir, out bool cancelled) {
    cancelled = false;
    var dlg = (IFileDialog)new FileOpenDialogRCW();
    try {
      uint opts;
      dlg.GetOptions(out opts);
      dlg.SetOptions((opts & ~0x00000020u) | 0x00001000u | 0x00000040u | 0x00000008u);
      dlg.SetTitle(title);
      if (!string.IsNullOrEmpty(initialDir) && System.IO.Directory.Exists(initialDir)) {
        Guid iid = typeof(IShellItem).GUID;
        IShellItem initItem;
        if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref iid, out initItem) == 0 && initItem != null) {
          try { dlg.SetFolder(initItem); } finally { Marshal.ReleaseComObject(initItem); }
        }
      }
      uint hr = dlg.Show(owner);
      if (hr == 0x800704C7u) { cancelled = true; return null; }
      if (hr != 0u) Marshal.ThrowExceptionForHR((int)hr);
      IShellItem result;
      dlg.GetResult(out result);
      try {
        string path;
        result.GetDisplayName(0x80058000u, out path);
        return path;
      } finally {
        Marshal.ReleaseComObject(result);
      }
    } finally {
      Marshal.ReleaseComObject(dlg);
    }
  }
}
'@
  $cancelled = $false
  $picked = [EasyMcpModernFilePicker]::Pick($f.Handle, 'Select CLI executable', $initDir, [ref]$cancelled)
  if ($cancelled) { exit 2 }
  if ($picked) { [Console]::Out.Write($picked); exit 0 }
  exit 2
} catch {
  $d = New-Object System.Windows.Forms.OpenFileDialog
  $d.Title = 'Select CLI executable'
  $d.CheckFileExists = $true
  $d.Multiselect = $false
  $d.Filter = 'Executables (*.exe;*.cmd;*.bat;*.com;*.ps1)|*.exe;*.cmd;*.bat;*.com;*.ps1|All files (*.*)|*.*'
  if ($initDir -and (Test-Path -LiteralPath $initDir)) { $d.InitialDirectory = $initDir }
  try {
    if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) {
      [Console]::Out.Write($d.FileName)
      exit 0
    } else {
      exit 2
    }
  } finally {
    $d.Dispose()
  }
} finally {
  $f.Close()
  $f.Dispose()
}
`;

function createFolderPicker({ spawnFn = spawn, platform = process.platform, env = process.env } = {}) {
  let activePicker = null;

  function runNativePicker(candidates, initDir, logTag, { signal, timeoutMs = 90000 } = {}) {
    if (activePicker) return Promise.resolve({ status: 'busy', path: null });
    return new Promise((resolve) => {
      const pickerEnv = { ...env, EASY_MCP_PICK_INIT: initDir };
      let settled = false, timedOut = false, aborted = false;
      let currentChild = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (activePicker === currentChild) activePicker = null;
        resolve(result);
      };
      const killChild = () => { try { currentChild?.kill(); } catch {} };
      const onAbort = () => { aborted = true; killChild(); finish({ status: 'cancelled', path: null }); };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => { timedOut = true; killChild(); finish({ status: 'timeout', path: null }); }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const launchCandidate = (idx) => {
        if (settled) return;
        const spec = candidates[idx];
        const child = spawnFn(spec.file, spec.args, { windowsHide: true, env: pickerEnv, stdio: ['ignore', 'pipe', 'pipe'] });
        currentChild = child;
        activePicker = child;
        let out = '', err = '';
        child.stdout.on('data', d => { out += d.toString('utf8'); });
        child.stderr.on('data', d => { if (err.length < 8192) err += d.toString('utf8'); });
        child.on('error', e => {
          if (e && e.code === 'ENOENT' && idx + 1 < candidates.length) {
            return launchCandidate(idx + 1);
          }
          finish({ status: 'error', path: null, error: e.message });
        });
        child.on('close', (code) => {
          if (timedOut || aborted || currentChild !== child) return;
          const picked = out.trim();
          if (code === 0 && picked) return finish({ status: 'ok', path: picked });
          const isCancel =
            (platform === 'win32' && (code === 2 || (code === 0 && !picked && !err.trim()))) ||
            (platform === 'darwin' && code === 1 && err.includes('-128')) ||
            (platform !== 'win32' && platform !== 'darwin' && code === 1);
          if (isCancel) return finish({ status: 'cancelled', path: null });
          const detail = err.trim() || `Picker exited with code ${code}`;
          console.error(`[${logTag}] failed:`, detail);
          finish({ status: 'error', path: null, error: detail });
        });
      };
      launchCandidate(0);
    });
  }

  function pickFolderNative(initialRoot, { signal, timeoutMs = 90000 } = {}) {
    const initDir = resolvePickerInitialDir(initialRoot);
    const candidates = [];
    if (platform === 'win32') {
      const sysRoot = env.SystemRoot || 'C:\\Windows';
      const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const encoded = Buffer.from(WIN32_MODERN_PICKER_PS, 'utf16le').toString('base64');
      candidates.push({
        file: psExe,
        args: ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-STA', '-EncodedCommand', encoded]
      });
    } else if (platform === 'darwin') {
      candidates.push({
        file: 'osascript',
        args: ['-e', 'set initPath to system attribute "EASY_MCP_PICK_INIT"\ntry\nPOSIX path of (choose folder with prompt "Select project folder" default location (POSIX file initPath))\non error number -128\nerror number -128\non error\nPOSIX path of (choose folder with prompt "Select project folder")\nend try']
      });
    } else {
      const initSlash = initDir.endsWith('/') ? initDir : initDir + '/';
      candidates.push({ file: 'zenity', args: ['--file-selection', '--directory', '--title=Select project folder', `--filename=${initSlash}`] });
      candidates.push({ file: 'kdialog', args: ['--getexistingdirectory', initDir, '--title', 'Select project folder'] });
    }
    return runNativePicker(candidates, initDir, 'pick-folder', { signal, timeoutMs });
  }

  function pickFileNative(initialRoot, { signal, timeoutMs = 90000 } = {}) {
    const initDir = resolvePickerInitialDir(initialRoot);
    const candidates = [];
    if (platform === 'win32') {
      const sysRoot = env.SystemRoot || 'C:\\Windows';
      const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const encoded = Buffer.from(WIN32_MODERN_FILE_PICKER_PS, 'utf16le').toString('base64');
      candidates.push({
        file: psExe,
        args: ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-STA', '-EncodedCommand', encoded]
      });
    } else if (platform === 'darwin') {
      candidates.push({
        file: 'osascript',
        args: ['-e', 'set initPath to system attribute "EASY_MCP_PICK_INIT"\ntry\nPOSIX path of (choose file with prompt "Select CLI executable" default location (POSIX file initPath))\non error number -128\nerror number -128\non error\nPOSIX path of (choose file with prompt "Select CLI executable")\nend try']
      });
    } else {
      const initSlash = initDir.endsWith('/') ? initDir : initDir + '/';
      candidates.push({ file: 'zenity', args: ['--file-selection', '--title=Select CLI executable', `--filename=${initSlash}`] });
      candidates.push({ file: 'kdialog', args: ['--getopenfilename', initDir, '--title', 'Select CLI executable'] });
    }
    return runNativePicker(candidates, initDir, 'pick-file', { signal, timeoutMs });
  }

  return { pickFolderNative, pickFileNative };
}

function resolvePickerInitialDir(initialRoot) {
  if (initialRoot && typeof initialRoot === 'string') {
    try {
      const st = fs.statSync(initialRoot);
      if (st.isDirectory()) return initialRoot;
      if (st.isFile()) return path.dirname(initialRoot);
    } catch {}
  }
  return os.homedir();
}

const defaultPicker = createFolderPicker();

module.exports = {
  createFolderPicker,
  resolvePickerInitialDir,
  pickFolderNative: defaultPicker.pickFolderNative,
  pickFileNative: defaultPicker.pickFileNative
};
