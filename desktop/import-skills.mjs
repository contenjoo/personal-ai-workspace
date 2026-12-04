import {importDesktopSkills} from '../skills-install.mjs';

const {imported,existing,skipped}=await importDesktopSkills();
for (const id of imported) console.log('설치판으로 복사했습니다.',id);
for (const id of existing) console.log('이미 설치되어 있습니다.',id);
for (const {id,reason} of skipped) console.error('복사하지 못했습니다.',id,reason);
if (!imported.length && !existing.length && !skipped.length) console.log('이전할 스킬이 없습니다.');
if (skipped.length) process.exitCode=1;
