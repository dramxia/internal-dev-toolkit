(() => {
  // src/kubesphere/mate/defaults.ts
  var ORIGIN = "https://kubesphere.hwzxs.com";
  var KEEP_ALIVE = {
    enabled: true,
    // 提前进入控制台的续签窗口，避免把唯一一次检查安排在到期边界。
    minutes: 5,
    // 首次确认会话失效时发送一次 Chrome 通知，可在偏好设置中关闭。
    notifyOnExpiry: true,
    minMinutes: 1,
    maxMinutes: 1440,
    // 周期事件迟到超过此毫秒数时，按唤醒补查处理，避免错过后再等待一整个周期。
    wakeDelayMs: 6e4,
    // 登录跳转后，每次只读复核与上一次检查完成之间的等待时间（毫秒）。
    retryDelaysMs: [3e3, 15e3, 6e4],
    // 缓存中暂时找不到令牌时，相对首次发现时间的只读复核时点（毫秒）。
    recoveryOffsetsMs: [3e3, 15e3, 3e4],
    // 保活记录的滚动保留时间，单位为毫秒。
    historyMs: 24 * 60 * 6e4
  };
  var education = {
    workspace: "learnking-pre",
    cluster: "learnking-pre",
    projectId: "anxun-aijnprv",
    project: "\u9884\u751F\u4EA7\u73AF\u5883-AI\u6559\u80B2\u7248"
  };
  var zhique = {
    workspace: "learnking-pre",
    cluster: "learnking-pre",
    projectId: "zhiquelpw5x",
    project: "\u9884\u751F\u4EA7-\u77E5\u96C0"
  };
  var DEFAULT_CLUSTER = education.cluster;
  function keyOf(project, pipeline) {
    return [project.cluster, project.projectId, pipeline].join(":");
  }
  function initial(project, alias, pipeline, repository, workload) {
    return {
      ...project,
      id: keyOf(project, pipeline),
      alias,
      pipeline,
      repository,
      ...workload && { workload },
      favorite: false,
      lastUsed: 0
    };
  }
  var DEFAULT_SERVICES = [
    initial(education, "homework", "anxun-ai-homework-java", "ai/homework", {
      cluster: education.cluster,
      namespace: "anxun-ai",
      kind: "deployments",
      name: "anxun-ai-homework-java"
    }),
    initial(education, "evaluation", "ai-evaluation-java", "ai/evaluation"),
    initial(education, "huayun-fastgpt", "anxun-ai-fastgpt-java", "ai/huayun-fastgpt"),
    initial(education, "huayun-tool", "anxun-ai-pandoc-java", "ai/huayun-tool"),
    initial(zhique, "zhique", "zhique-java", "zhique/zhique")
  ];
  var POLICY = {
    timeout: 18e3,
    // 后台运行核权总预算、首次只读请求上限与单次重试间隔，单位为毫秒。
    permissionTimeout: 1e4,
    permissionAttempt: 4e3,
    permissionRetryDelay: 350,
    // 按需核验已完成的打包。批次须在本机桥 45 秒超时前返回，日志仅读入内存。
    evidenceTimeout: 35e3,
    logMaxBytes: 4 * 1024 * 1024,
    logMaxPages: 8,
    // 仅在用户主动登录后等待控制台渲染钉钉入口，超时后保留原生登录页面。
    loginEntryWait: 8e3,
    panelPoll: 1e4,
    // 生产视图仅在面板可见时查询正在更新的部署，单位为毫秒。
    rolloutPoll: 15e3,
    // 同一面板核实当前账号后，可先展示最近一次完整目录的时限（毫秒）。每次进入仍重新读取。
    observerTtl: 6e4,
    alarmMinutes: 1,
    pageSize: 50,
    concurrency: 4,
    historyLimit: 30,
    prepareTimeout: 45e3,
    // 流水线已发布后继续只读核实滚动更新，最多十分钟。
    readinessTimeout: 10 * 6e4,
    reconcileWindow: 18e4,
    latestTtl: 6e4,
    // 仅可见卡片回看最近运行。限制单卡片额外的阶段请求次数和总等待时间（毫秒）。
    branchHistoryLimit: 20,
    branchStageLimit: 3,
    branchLookupTimeout: 4e3,
    previewTtl: 3e5,
    catalogTtl: 15 * 6e4
  };

  // src/kubesphere/mate/shared.ts
  function object(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }
  function string(value) {
    return typeof value === "string" ? value : "";
  }

  // src/kubesphere/mate/catalog.ts
  function isSegment(value) {
    return typeof value === "string" && value.length <= 253 && value.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part));
  }

  // src/kubesphere/mate/writeGuard.ts
  function runServiceId(path) {
    if (typeof path !== "string") return;
    const target = /^\/kapis\/clusters\/([a-z0-9.-]+)\/devops\.kubesphere\.io\/v1alpha3\/namespaces\/([a-z0-9.-]+)\/pipelines\/([a-z0-9.-]+)\/pipelineruns$/.exec(
      path
    );
    if (!target || target[1] !== DEFAULT_CLUSTER || !isSegment(target[2]) || !isSegment(target[3])) return;
    return [target[1], target[2], target[3]].join(":");
  }
  function writableRunPath(path, pagePath) {
    const serviceId = runServiceId(path);
    if (!serviceId) return false;
    if (pagePath === void 0) return true;
    const [, project, pipeline] = serviceId.split(":");
    const workspace = pagePath.split("/")[1];
    if (!isSegment(workspace)) return false;
    const prefix = `/${workspace}/clusters/${DEFAULT_CLUSTER}/devops`;
    return pagePath === `${prefix}/${project}/pipelines/${pipeline}/pipeline`;
  }

  // src/kubesphere/mate/runPermission.ts
  function isRolePath(path) {
    const m = /^\/kapis\/clusters\/([^/]+)\/iam\.kubesphere\.io\/v1alpha2\/devops\/([^/]+)\/members\/([^/]+)\/roles$/.exec(
      path
    );
    if (m) return m[1] === DEFAULT_CLUSTER && isSegment(m[2]) && isSegment(m[3]);
    const workspace = /^\/kapis\/iam\.kubesphere\.io\/v1alpha2\/workspaces\/([^/]+)\/workspacemembers\/([^/]+)\/workspaceroles$/.exec(
      path
    );
    return !!workspace && isSegment(workspace[1]) && isSegment(workspace[2]);
  }
  function consoleSubject(html) {
    const matches = html.matchAll(/\bwindow\.globals\s*=\s*JSON\.parse\(\s*`([^`]+)`\s*\)/g);
    const data = matches.next().value?.[1];
    if (!data || !matches.next().done) return "";
    try {
      const globals = object(JSON.parse(data));
      if (!Object.keys(object(globals.ksConfig)).length || "oauthServers" in globals) return "";
      return string(object(globals.user).username);
    } catch {
      return "";
    }
  }

  // src/kubesphere/mate/page.ts
  var SESSION_PORT = "kubesphere:session";

  // src/kubesphere/mate/transport.ts
  function authFailure(status, data) {
    const error = object(data);
    if ((status === 400 || status === 401) && error.error === "invalid_grant") return "grant";
    if (status !== 401) return;
    const message = string(error.message);
    if (/\bjwt:\s*token is expired\b/i.test(message)) return "expired";
    if (/\btoken not found in cache\b/i.test(message)) return "revoked";
  }
  async function rejectedReply(response) {
    const status = response.status;
    if ((status === 401 || status === 400) && response.headers.get("content-type")?.includes("json")) {
      const failure = authFailure(status, await response.json().catch(() => null));
      if (failure) return { status, authFailure: failure };
    }
    return { status };
  }
  function isLogPath(path) {
    const match = /^\/kapis\/clusters\/([a-z0-9.-]+)\/devops\.kubesphere\.io\/v1alpha2\/devops\/[a-z0-9.-]+\/pipelines\/[a-z0-9.-]+\/runs\/[1-9]\d*\/log\/\?start=\d+$/.exec(
      path
    );
    return match?.[1] === DEFAULT_CLUSTER;
  }
  async function readLogPage(response) {
    const headers = response.headers;
    if (response.status !== 200 || !/^text\/plain\b/i.test(headers.get("content-type") ?? "") || !response.body)
      return { status: 502 };
    if (headers.get("x-file-size-limit-out")?.toLowerCase() === "true" || Number(headers.get("content-length")) > POLICY.logMaxBytes)
      return { status: 413 };
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    for (; ; ) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > POLICY.logMaxBytes) {
        await reader.cancel();
        return { status: 413 };
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    const more = headers.get("x-more-data")?.toLowerCase();
    if (more && !["true", "false"].includes(more)) return { status: 502 };
    const next = more === "true" ? Number(headers.get("x-text-size")) : null;
    if (next !== null && (!Number.isSafeInteger(next) || next <= 0)) return { status: 413 };
    return { status: 200, data: { text: text + decoder.decode(), bytes, next } };
  }
  async function requestJSON({ path, body, deadline }, forPermission = false) {
    const identity = body === void 0 && path === "/oauth/userinfo";
    const log = body === void 0 && isLogPath(path);
    const directory = !body && /^\/kapis\/clusters\/[a-z0-9.-]+\/tenant\.kubesphere\.io\/v1alpha2\/workspaces\/[a-z0-9.-]+\/devops\?page=\d+&limit=\d+$/.test(
      path
    );
    if (!identity && !log && !directory && !(forPermission && body === void 0 && isRolePath(path)) && !/^\/kapis\/clusters\/[a-z0-9.-]+\/(devops|resources)\.kubesphere\.io\/v1alpha3\//.test(path) || path.includes("..") || body && !writableRunPath(path)) {
      return { status: 400 };
    }
    try {
      const timeout = deadline === void 0 ? POLICY.timeout : Math.min(POLICY.timeout, deadline - Date.now());
      if (timeout <= 0) return { status: 408 };
      const response = await fetch(ORIGIN + path, {
        method: body ? "POST" : "GET",
        credentials: "include",
        referrerPolicy: "origin",
        cache: "no-store",
        redirect: "manual",
        headers: log ? { Accept: "text/plain" } : { Accept: "application/json", "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : void 0,
        signal: AbortSignal.timeout(timeout)
      });
      if (response.type === "opaqueredirect") return { status: 401, issue: "redirect" };
      if (!response.ok) return await rejectedReply(response);
      if (response.headers.get("content-type")?.includes("text/html")) {
        if (identity && forPermission && response.status === 200) {
          const sub = consoleSubject(await response.text());
          if (sub) return { status: 200, data: { sub } };
        }
        return { status: 401, issue: "html" };
      }
      if (log) return await readLogPage(response);
      const text = await response.text();
      if (!text.trim() && body) return { status: response.status };
      const data = JSON.parse(text);
      const error = object(data);
      if (error.status === "Failure" || Number(error.code) >= 400) {
        const status = Number(error.code) || 500;
        return { status, issue: "business", authFailure: authFailure(status, error) };
      }
      return { status: response.status, data: identity ? { sub: string(object(data).sub) } : data };
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError")
        return { status: deadline === void 0 ? 0 : 408, issue: "timeout" };
      return { status: 0, issue: error instanceof SyntaxError ? "invalid" : "network" };
    }
  }

  // src/kubesphere/mate/login.ts
  function isLoginPage(url) {
    if (!url?.startsWith(ORIGIN + "/")) return false;
    const { pathname, hash: hash2 } = new URL(url);
    return /^\/login\/?$/i.test(pathname) || /^#\/login(?:[/?]|$)/i.test(hash2);
  }
  function isDingTalkLabel(text) {
    return /^(?:通过(?:dingtalk|钉钉)登录|钉钉登录|(?:login|signin)withdingtalk)$/i.test(
      text.replace(/\s/g, "")
    );
  }

  // src/kubesphere/session.ts
  function dingTalkEntry() {
    const buttons = document.querySelectorAll('button, a, [role="button"], div, span');
    return Array.from(buttons).find(
      (el) => isDingTalkLabel(el.textContent ?? "") && el.getClientRects().length > 0 && (el.matches('button, a, [role="button"]') || getComputedStyle(el).cursor === "pointer") && getComputedStyle(el).visibility === "visible" && !el.closest(':disabled, [aria-disabled="true"]')
    );
  }
  if (window.top === window && location.origin === ORIGIN) {
    let launched = false;
    let grant;
    chrome.runtime.onConnect.addListener((port) => {
      const { sender } = port;
      if (port.name !== SESSION_PORT || sender?.id !== chrome.runtime.id || sender.tab || sender.url && sender.url !== chrome.runtime.getURL("background.js"))
        return;
      let consumed = false;
      port.onDisconnect.addListener(() => {
        consumed = true;
      });
      const respond = (value) => {
        try {
          port.postMessage(value);
        } catch {
        }
      };
      port.onMessage.addListener((message) => {
        if (consumed || !message || window.top !== window || location.origin !== ORIGIN) return;
        consumed = true;
        if (message.action === "ks-login-ready") {
          respond(true);
          return;
        }
        if (message.action === "ks-dingtalk") {
          if (launched || document.hidden) {
            respond("manual");
            return;
          }
          if (!isLoginPage(location.href) && location.pathname !== "/") {
            respond("console");
            return;
          }
          const entry = dingTalkEntry();
          if (!entry) {
            const consoleReady = !isLoginPage(location.href) && /工作台|流水线配置|平台管理/.test(document.body.innerText);
            respond(consoleReady ? "console" : "waiting");
            return;
          }
          launched = true;
          respond("started");
          entry.click();
          return;
        }
        if (message.action === "ks-request") {
          if (message.spec?.body) {
            const approved = grant;
            grant = void 0;
            if (!approved || approved.url !== location.href || approved.expires <= Date.now() || !writableRunPath(message.spec.path, location.pathname)) {
              respond({ status: 403 });
              return;
            }
          }
          void requestJSON(message.spec, message.spec?.path === "/oauth/userinfo").then(respond, () => respond({ status: 0 }));
          return;
        }
        if (message.action === "ks-can-run" && message.url === location.href) {
          const content = document.body.innerText;
          const button = Array.from(document.querySelectorAll("button")).find(
            (b) => b.innerText.replace(/\s/g, "") === "\u8FD0\u884C" && b.getClientRects().length
          );
          grant = void 0;
          if (content.includes("\u767B\u5F55") && !content.includes("\u6D41\u6C34\u7EBF\u914D\u7F6E")) respond("login");
          else if (content.includes("\u6CA1\u6709\u6743\u9650") || content.includes("\u65E0\u6743\u8BBF\u95EE")) respond("denied");
          else if (button && !button.disabled && button.getAttribute("aria-disabled") !== "true") {
            grant = { url: location.href, expires: Date.now() + 1e4 };
            respond("allowed");
          } else respond("waiting");
        }
      });
    });
  }
})();
