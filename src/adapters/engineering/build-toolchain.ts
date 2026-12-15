import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type BuildTool = 'cmake' | 'ninja' | 'gcc' | 'make' | 'platformio';
export type BuildToolResolution = { path:string; source:'owner-override'|'path'|'known-install' };
type Options = { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string };
const names:Record<BuildTool,string[]> = {
  cmake:['cmake'], ninja:['ninja'], gcc:['gcc'], make:['mingw32-make','make','gmake'], platformio:['pio','platformio']
};
const overrideKeys:Record<BuildTool,string> = {
  cmake:'RWMCP_CMAKE_EXECUTABLE',ninja:'RWMCP_NINJA_EXECUTABLE',gcc:'RWMCP_GCC_EXECUTABLE',
  make:'RWMCP_MAKE_EXECUTABLE',platformio:'RWMCP_PLATFORMIO_EXECUTABLE'
};

async function regularExecutable(file:string, platform:NodeJS.Platform):Promise<string|undefined>{
  try{
    const real=await fs.realpath(file);
    if(!(await fs.stat(real)).isFile())return undefined;
    if(platform==='win32' && path.extname(real).toLowerCase()!=='.exe')return undefined;
    if(platform!=='win32')await fs.access(real,1);
    return real;
  }catch{return undefined;}
}

async function versioned(root:string,leaf:string,platform:NodeJS.Platform):Promise<string|undefined>{
  let dirs:string[];
  try { dirs=(await fs.readdir(root,{withFileTypes:true})).filter(e=>e.isDirectory()).map(e=>e.name); }
  catch(e){if(['ENOENT','ENOTDIR'].includes((e as NodeJS.ErrnoException).code??''))return undefined;throw e;}
  if(dirs.length>128)throw new Error('Toolchain discovery directory exceeds bounded search: '+root);
  const paths=(await Promise.all(dirs.map(d=>regularExecutable(path.join(root,d,leaf),platform)))).filter((p):p is string=>Boolean(p));
  const unique=[...new Set(paths)];
  if(unique.length>1)throw new Error('Toolchain selection ambiguous; set an explicit owner executable override for '+root);
  return unique[0];
}

// Never search a project directory, install a tool, or mutate the global PATH.
// Standard installation roots have documented precedence. Multiple versions
// inside one root require an explicit owner selection, not a guessed newest.
export async function resolveBuildTool(tool:BuildTool,options:Options={}):Promise<BuildToolResolution|undefined>{
  const env=options.env??process.env,platform=options.platform??os.platform(),home=options.home??os.homedir();
  const key=overrideKeys[tool],override=env[key]?.trim();
  if(override){
    if(!path.isAbsolute(override)||/[\0\r\n]/.test(override))throw new Error(key+' must be an absolute executable path.');
    const resolved=await regularExecutable(override,platform);
    if(!resolved)throw new Error('Configured toolchain executable not found: '+key);
    return {path:resolved,source:'owner-override'};
  }
  // Use only absolute directories, not the current directory or relative PATH entries.
  const dirs=(env.PATH??env.Path??'').split(path.delimiter).filter(p=>path.isAbsolute(p));
  const aliases=platform==='win32'?names[tool]:tool==='make'?['make','gmake']:names[tool];
  for(const dir of dirs)for(const name of aliases){
    const f=await regularExecutable(path.join(dir,name+(platform==='win32'?'.exe':'')),platform);
    if(f)return {path:f,source:'path'};
  }
  const known=async(file:string)=>{const f=await regularExecutable(file,platform);return f?{path:f,source:'known-install' as const}:undefined;};
  if(platform==='win32'){
    const esp=env.RWMCP_ESPRESSIF_HOME||'C:\\Espressif';
    if(!path.isAbsolute(esp))throw new Error('RWMCP_ESPRESSIF_HOME must be absolute.');
    const pf=env.ProgramFiles||'C:\\Program Files';
    const pio=path.join(home,'.platformio');
    const direct:Record<BuildTool,string[]> = {
      cmake:[path.join(pf,'CMake','bin','cmake.exe')],
      ninja:[path.join(pf,'Ninja','ninja.exe')],
      gcc:['C:\\msys64\\ucrt64\\bin\\gcc.exe','C:\\msys64\\mingw64\\bin\\gcc.exe',path.join(pio,'packages','toolchain-gccmingw32','bin','gcc.exe')],
      make:['C:\\msys64\\ucrt64\\bin\\mingw32-make.exe','C:\\msys64\\mingw64\\bin\\mingw32-make.exe',path.join(pio,'packages','toolchain-gccmingw32','bin','mingw32-make.exe')],
      platformio:[path.join(pio,'penv','Scripts','pio.exe'),path.join(pio,'penv','Scripts','platformio.exe')]
    };
    for(const file of direct[tool]){const result=await known(file);if(result)return result;}
    if(tool==='cmake'||tool==='ninja'){
      const leaf=tool==='cmake'?path.join('bin','cmake.exe'):'ninja.exe';
      for(const root of [path.join(esp,'tools',tool),path.join(home,'.espressif','tools',tool)]){
        const file=await versioned(root,leaf,platform);
        if(file)return {path:file,source:'known-install'};
      }
    }
  }else{
    if(tool==='platformio'){const result=await known(path.join(home,'.platformio','penv','bin','pio'));if(result)return result;}
    for(const root of ['/usr/local/bin','/usr/bin']){
      for(const name of aliases){const result=await known(path.join(root,name));if(result)return result;}
    }
  }
  return undefined;
}
