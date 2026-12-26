'use strict';
const path=require('node:path');
const {execFile}=require('node:child_process');

// Query the caller's primary token by PID, never the PowerShell child's token.
// TokenElevation (20) distinguishes a filtered UAC token from an elevated one.
const query=`$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ForgeToken {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int length);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static int Elevation(int pid) {
    IntPtr process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (process == IntPtr.Zero) return -1;
    try {
      IntPtr token;
      if (!OpenProcessToken(process, 8, out token)) return -1; // TOKEN_QUERY
      try {
        int value, length;
        return GetTokenInformation(token, 20, out value, 4, out length) && length == 4 ? value : -1;
      } finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }
}
'@
[ForgeToken]::Elevation(${process.pid})`;

let pending;
module.exports=function processPermissions(){
  if(pending)return pending;
  const {SystemRoot}=process.env;
  if(process.platform!=='win32'||!path.isAbsolute(SystemRoot||''))return {pid:process.pid,elevated:null};
  const exe=path.join(SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  pending=new Promise(resolve=>{
    execFile(exe,['-NoLogo','-NoProfile','-NonInteractive','-Command',query],{windowsHide:true,timeout:5000},(error,stdout)=>{
      const value=error?'':stdout.trim();
      const elevated=value==='1'?true:value==='0'?false:null;
      if(elevated===null)pending=undefined;
      resolve({pid:process.pid,elevated});
    });
  });
  return pending;
};
