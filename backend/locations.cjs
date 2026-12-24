'use strict';
const os=require('node:os');
const path=require('node:path');
const fs=require('node:fs');
const dataDir=process.env.FORGE_DATA || path.join(os.homedir(),'.forge-omp');
const installed=path.join(process.env.LOCALAPPDATA||'', 'omp','omp.exe');
const ompPath=process.env.FORGE_OMP || (fs.existsSync(installed)?installed:'omp');
module.exports={dataDir,ompPath};
