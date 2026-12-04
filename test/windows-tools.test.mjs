import test from 'node:test';
import assert from 'node:assert/strict';
import {windowsProvider,windowsPython} from '../tool-paths.mjs';

test('Windows native CLI and official npm entry points work without a command shell',()=>{
  const prefix=String.raw`C:\Users\Sample User\AppData\Roaming\npm`;
  const env={APPDATA:String.raw`C:\Users\Sample User\AppData\Roaming`, PATH:String.raw`.;relative-bin;"C:\Program Files\Tools"`};
  const native=String.raw`C:\Program Files\Tools\claude.exe`;
  assert.deepEqual(windowsProvider('claude',env,path=>path===native),{command:native,args:[]});
  const js=prefix+'\\node_modules\\@openai\\codex\\bin\\codex.js';
  assert.deepEqual(windowsProvider('codex',env,path=>path===js),{command:process.execPath,args:[js]});
  assert.throws(()=>windowsProvider('codex',env,path=>path.endsWith('.cmd')||!path.includes(':')), {code:'ENOENT'});
});

test('Windows workbook operations use Python or the py launcher and skip Store aliases',()=>{
  const store='C:\\Users\\tester\\AppData\\Local\\Microsoft\\WindowsApps';
  const dir='C:\\System tools';
  const env={PATH:store+';'+dir};
  assert.equal(windowsPython({PATH:store},()=>true),undefined);
  assert.deepEqual(windowsPython(env,path=>path===dir+'\\python.exe'),{command:dir+'\\python.exe',args:[]});
  assert.deepEqual(windowsPython(env,path=>path===dir+'\\py.exe'),{command:dir+'\\py.exe',args:['-3']});
});
