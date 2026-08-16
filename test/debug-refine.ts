import { refineIntent } from '../src/llm/router';
console.log('refineIntent(kb, 我在天津, true) =', refineIntent('kb', '我在天津', true));
console.log('refineIntent(kb, 我在天津, false) =', refineIntent('kb', '我在天津', false));
console.log('regex test:', /^(我在|我住|我家在|我是)[^\s，。]{1,15}$/.test('我在天津'));
