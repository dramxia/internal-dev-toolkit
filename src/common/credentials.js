/* 账号密码仅用于内部调试，明文保存在扩展本地。 */
(() => {
  'use strict';
  const ns = globalThis.InternalDevToolkit;
  const EMPTY = Object.freeze({ account: '', password: '' });

  async function getCredentials(target) {
    const env = ns.adminEnvironment;
    const scope = env.resolve(target);
    const key = env.key('adminCredentials', scope);
    const value = (await chrome.storage.local.get(key))[key];
    const { baseUrl, session } = await env.assertCurrent(scope);
    if (!value || value.baseUrl !== baseUrl || (session?.account != null && session.account !== value.account)) return EMPTY;
    return { account: value.account || '', password: value.password || '' };
  }

  function saveCredentials(value, target, sessionId) {
    const env = ns.adminEnvironment;
    const scope = env.resolve(target);
    const baseUrl = ns.currentProject.getBaseUrl();
    const account = String(value?.account || '').trim();
    const password = String(value?.password || '');
    return env.exclusive(async () => {
      const previous = await getCredentials(scope);
      const { session } = await env.capture({ scope, baseUrl, sessionId });
      const changes = { [env.key('adminCredentials', scope)]: account ? { account, password, baseUrl } : null };
      if ((session?.account || '') !== account || previous.password !== password || !account) {
        Object.assign(changes, env.resetSession(scope, account, baseUrl), { [env.key('adminToken', scope)]: null });
      }
      await chrome.storage.local.set(changes);
      return { account, password };
    });
  }

  ns.credentials = {
    EMPTY, getCredentials, saveCredentials,
    clearCredentials: (scope, sessionId) => saveCredentials(null, scope, sessionId),
  };
})();
