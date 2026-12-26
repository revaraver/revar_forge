'use strict'
const path=require('node:path')
const {spawnSync}=require('node:child_process')

// Map the EXE as data only. Update the original RT_MANIFEST languages in one
// transaction; replacing the manifest with a template loses Electron settings.
const script=String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -ReferencedAssemblies System.dll,System.Xml.dll -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Xml;

public static class Manifest {
    const int RT_MANIFEST = 24, CREATEPROCESS_MANIFEST_RESOURCE_ID = 1;
    const uint LOAD_LIBRARY_AS_DATAFILE_EXCLUSIVE = 0x40;
    delegate bool LanguageCallback(IntPtr module, IntPtr type, IntPtr name, ushort language, IntPtr param);
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern IntPtr LoadLibraryEx(string file, IntPtr reserved, uint flags);
    [DllImport("kernel32")] static extern bool FreeLibrary(IntPtr module);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool EnumResourceLanguagesW(IntPtr module, IntPtr type, IntPtr name, LanguageCallback callback, IntPtr param);
    [DllImport("kernel32", SetLastError=true)]
    static extern IntPtr FindResourceExW(IntPtr module, IntPtr type, IntPtr name, ushort language);
    [DllImport("kernel32", SetLastError=true)] static extern int SizeofResource(IntPtr module, IntPtr resource);
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr LoadResource(IntPtr module, IntPtr resource);
    [DllImport("kernel32")] static extern IntPtr LockResource(IntPtr data);
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern IntPtr BeginUpdateResource(string file, bool deleteExisting);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool UpdateResourceW(IntPtr update, IntPtr type, IntPtr name, ushort language, byte[] bytes, int size);
    [DllImport("kernel32", SetLastError=true)] static extern bool EndUpdateResourceW(IntPtr update, bool discard);

    static IntPtr Check(IntPtr handle) {
        if (handle == IntPtr.Zero) throw new Win32Exception();
        return handle;
    }
    static readonly IntPtr type = new IntPtr(RT_MANIFEST), name = new IntPtr(CREATEPROCESS_MANIFEST_RESOURCE_ID);
    static readonly Encoding utf8 = new UTF8Encoding(false, true);
    static string Level(string text) {
        var doc = new XmlDocument { XmlResolver = null };
        doc.LoadXml(text.TrimStart('\uFEFF').TrimEnd('\0'));
        var ns = new XmlNamespaceManager(doc.NameTable);
        ns.AddNamespace("v3", "urn:schemas-microsoft-com:asm.v3");
        var levels = doc.SelectNodes("/*/v3:trustInfo/v3:security/v3:requestedPrivileges/v3:requestedExecutionLevel/@level", ns);
        if (levels.Count != 1) throw new Exception("Expected one requestedExecutionLevel");
        return levels[0].Value;
    }
    public static string Run(string file, string target) {
        var changes = new Dictionary<ushort, byte[]>();
        string level = null;
        IntPtr module = Check(LoadLibraryEx(file, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE_EXCLUSIVE));
        try {
            var languages = new List<ushort>();
            if (!EnumResourceLanguagesW(module, type, name, (m,t,n,lang,p) => { languages.Add(lang); return true; }, IntPtr.Zero))
                throw new Win32Exception();
            foreach (ushort lang in languages) {
                IntPtr resource = Check(FindResourceExW(module, type, name, lang));
                var bytes = new byte[SizeofResource(module, resource)];
                Marshal.Copy(Check(LockResource(Check(LoadResource(module, resource)))), bytes, 0, bytes.Length);
                string text = utf8.GetString(bytes);
                string current = Level(text);
                if (level != null && level != current) throw new Exception("Inconsistent execution levels");
                level = current;
                if (String.IsNullOrEmpty(target) || level == target) continue;
                if (level != "asInvoker" && level != "requireAdministrator") throw new Exception("Unexpected execution level: " + level);
                // Keep the BOM, formatting, namespaces and every other attribute byte-for-byte.
                int index = text.IndexOf(level, StringComparison.Ordinal);
                if (index < 0 || index != text.LastIndexOf(level, StringComparison.Ordinal))
                    throw new Exception("Ambiguous execution level");
                string updated = text.Remove(index, level.Length).Insert(index, target);
                if (Level(updated) != target) throw new Exception("Invalid manifest edit");
                changes.Add(lang, utf8.GetBytes(updated));
            }
        } finally { FreeLibrary(module); }
        if (level == null) throw new Exception("Missing EXE manifest");
        if (changes.Count == 0) return level;
        IntPtr update = Check(BeginUpdateResource(file, false));
        bool discard = true;
        try {
            foreach (var change in changes)
                if (!UpdateResourceW(update, type, name, change.Key, change.Value, change.Value.Length))
                    throw new Win32Exception();
            discard = false;
        } finally {
            if (!EndUpdateResourceW(update, discard) && !discard) throw new Win32Exception();
        }
        return Run(file, null);
    }
}
'@
[Manifest]::Run($env:FORGE_MANIFEST_FILE, $env:FORGE_MANIFEST_LEVEL)
`
function run(file,target){
  const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe')
  const result=spawnSync(powershell,['-NoProfile','-NonInteractive','-Command',script],{
    windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe'],
    env:{...process.env,FORGE_MANIFEST_FILE:path.resolve(file),FORGE_MANIFEST_LEVEL:target}
  })
  if(result.error)throw result.error
  if(result.status!==0)throw Error(`EXE 清单处理失败 ${file} ${result.stderr.trim()}`)
  return result.stdout.trim()
}
function executionLevel(file){return run(file,'')}
function setExecutionLevel(file,target='asInvoker'){
  if(target!=='asInvoker'&&target!=='requireAdministrator')throw Error('无效的 EXE 执行级别')
  const level=run(file,target)
  if(level!==target)throw Error(`EXE 执行级别校验失败 ${file}: ${level}`)
  return level
}
module.exports={setExecutionLevel,executionLevel}
