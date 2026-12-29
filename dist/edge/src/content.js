// ChatGPT Export - content script
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const pageFetch = globalThis.content && globalThis.content.fetch ? globalThis.content.fetch.bind(globalThis.content) : fetch;
  const PAGE_SIZE = 100;
  const DELAY_MS = 300;
  const DEFAULT_JEX_CONVERSATION_DELAY_MS = 2000;
  const MIME_EXT = {
    "image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif","image/svg+xml":"svg","image/avif":"avif",
    "application/pdf":"pdf","text/plain":"txt","text/csv":"csv","application/json":"json","application/zip":"zip",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document":"docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":"xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation":"pptx"
  };

  const EXT_MIME = {
    jpg:"image/jpeg", jpeg:"image/jpeg", png:"image/png", webp:"image/webp", gif:"image/gif", svg:"image/svg+xml", avif:"image/avif",
    pdf:"application/pdf", txt:"text/plain", md:"text/markdown", csv:"text/csv", json:"application/json", zip:"application/zip",
    docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx:"application/vnd.openxmlformats-officedocument.presentationml.presentation",
    html:"text/html", htm:"text/html", xml:"application/xml", js:"text/javascript", css:"text/css",
    mp3:"audio/mpeg", wav:"audio/wav", ogg:"audio/ogg", mp4:"video/mp4", webm:"video/webm"
  };

  let sessionCache = null;
  let busy = false;
  let busyKind = '';
  let concurrentActionBusy = false;
  let jobCancelled = false;
  let jobAbortController = null;
  let progressState = null;
  let activityState = [];
  let lastExportState = null;
  let liveFailureDetails = [];
  let lastProgressFailureCount = 0;
  let allDownloadsVerified = true;
  let rateLimitUntil = 0;
  let managerListCache = null;
  let pendingDeletion = null;
  const managerDeletedDuringScan = new Set();
  const progressListeners = new Set();

  function checkCancelled(){if(jobCancelled){const error=new Error('Export cancelled by user. You can start a new export.');error.name='AbortError';throw error;}}
  async function jobSleep(ms){const end=Date.now()+Math.max(0,ms);while(Date.now()<end){checkCancelled();await sleep(Math.min(150, end-Date.now()));}checkCancelled();}
  const capabilityState = {};
  const diagnosticEvents = [];
  const DIAGNOSTIC_LIMIT = 1000;

  function redactDiagnosticText(value) {
    return String(value == null ? '' : value)
      .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer <redacted>')
      .replace(/([?&](?:access_token|token|auth|key|signature|sig|sandbox_path|message_id|conversation_id)=)[^&#\s]*/gi, '$1<redacted>')
      .replace(/(\/(?:conversation|share|files(?:\/download)?)\/)[A-Za-z0-9_-]{8,}/gi, '$1<id>')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>');
  }

  function diagnosticDetails(value, depth = 0) {
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return redactDiagnosticText(value);
    if (value instanceof Error) return {name:value.name||'Error', message:redactDiagnosticText(value.message||value), stack:value.stack?redactDiagnosticText(value.stack):null, status:value.status||null};
    if (depth > 3) return '[truncated]';
    if (Array.isArray(value)) return value.slice(0, 30).map(v=>diagnosticDetails(v, depth+1));
    if (typeof value === 'object') {
      const out={};
      for (const [k,v] of Object.entries(value)) {
        if (/token|authorization|cookie|content|message|text|body|data/i.test(k)) { out[k]='<omitted>'; continue; }
        out[k]=diagnosticDetails(v, depth+1);
      }
      return out;
    }
    return redactDiagnosticText(value);
  }

  function diag(event, details = null) {
    diagnosticEvents.push({at:new Date().toISOString(), event, ...(details==null?{}:{details:diagnosticDetails(details)})});
    if (diagnosticEvents.length > DIAGNOSTIC_LIMIT) diagnosticEvents.splice(0, diagnosticEvents.length-DIAGNOSTIC_LIMIT);
  }

  function resetDiagnostics(kind, opts = null) {
    diagnosticEvents.length=0;
    diag('export.start',{kind, options:opts ? {
      format:opts.format||null, rawOnly:!!opts.rawOnly, md:!!opts.md, html:!!opts.html, images:!!opts.images, files:!!opts.files, json:!!opts.json,
      thinking:!!opts.thinking, embeddedMd:!!opts.embeddedMd, modernEmbeddedMd:!!opts.modernEmbeddedMd, branches:!!opts.branches,
      incremental:!!opts.incremental, checksums:!!opts.checksums, partSizeMB:opts.partSizeMB
    }:null});
  }

  function safeDiagnosticPath() {
    return location.pathname.split('/').map(part=>/^[A-Za-z0-9_~-]{16,}$/.test(part)?`<id:${part.length}>`:part).join('/');
  }

  function targetDiagnosticSummary() {
    const t=currentTarget();
    if(!t)return null;
    return {type:t.type, shareRoute:t.shareRoute||null, id_length:String(t.id||t.dotId||'').length};
  }

  function diagnosticSnapshot(extra = {}) {
    let version='unknown'; try{version=api.runtime.getManifest().version||'unknown';}catch(_){}
    return {
      schema:1, extension_version:version, generated_at:new Date().toISOString(),
      page:{origin:location.origin, path:safeDiagnosticPath()}, target:targetDiagnosticSummary(), busy,
      capabilities:capabilitySnapshot(), events:diagnosticEvents.slice(), ...diagnosticDetails(extra)
    };
  }

  function diagnosticLog(extra = {}) {
    return JSON.stringify({
      notice:'Diagnostic log generated locally. Conversation text, authentication tokens, query strings, and raw message content are intentionally omitted.',
      ...diagnosticSnapshot(extra)
    },null,2)+'\n';
  }
  function setCapability(name, status, detail = '') {
    const prev = capabilityState[name];
    if (prev && prev.status === 'available' && status !== 'available') return;
    capabilityState[name] = { status, detail: redactDiagnosticText(detail || ''), checked_at: new Date().toISOString() };
    diag('capability',{name,status,detail});
  }
  function capabilitySnapshot() { return JSON.parse(JSON.stringify(capabilityState)); }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function getSession(force = false, signal = jobAbortController && jobAbortController.signal) {
    if (sessionCache && !force) return sessionCache;
    const res = await pageFetch('/api/auth/session', {credentials:'include', cache:'no-store', signal});
    if (!res.ok) throw new Error(`Session not found (HTTP ${res.status}). Sign in to ChatGPT again.`);
    const data = await res.json();
    // Certains workspaces utilisent surtout les cookies de session. Le Bearer token est
    // Used when available, but its absence must not prevent DOM/cookie fallbacks.
    if (!data.accessToken) setCapability('bearer_token', 'unavailable', 'Session sans accessToken; mode cookies/fallback.');
    else setCapability('bearer_token', 'available');
    sessionCache = data;
    return data;
  }

  function cookieAccountId() {
    const m = document.cookie.match(/(?:^|;\s*)_account=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }

  function collectAccountIds(session) {
    const ids = [];
    const add = (x) => { if (typeof x === 'string' && x && !ids.includes(x)) ids.push(x); };
    add(session && session.account && session.account.id);
    add(session && session.activeAccount && (session.activeAccount.id || session.activeAccount.account_id));
    add(session && session.workspace && (session.workspace.id || session.workspace.account_id || session.workspace.workspace_id));
    add(session && session.accountId);
    add(session && session.user && session.user.account_id);
    for (const arr of [session && session.accounts, session && session.workspaces, session && session.user && session.user.accounts, session && session.user && session.user.workspaces]) {
      if (Array.isArray(arr)) for (const a of arr) add(typeof a === 'string' ? a : a && (a.id || a.account_id || a.workspace_id));
    }
    add(cookieAccountId());
    setCapability('workspace_discovery', ids.length ? 'available' : 'fallback', `${ids.length} workspace/account ID(s) detected`);
    return ids.length ? ids : [null];
  }

  function retryAfterMs(response) {
    const value=response.headers&&response.headers.get('Retry-After');
    if(!value)return null;
    const seconds=Number(value);
    if(Number.isFinite(seconds)&&seconds>=0)return seconds*1000;
    const date=Date.parse(value);
    return Number.isFinite(date)?Math.max(0,date-Date.now()):null;
  }
  async function waitForRateLimit(signal = jobAbortController && jobAbortController.signal) {
    while(rateLimitUntil>Date.now()){
      checkCancelled();
      if(signal&&signal.aborted)throw signal.reason||new DOMException('The operation was aborted.','AbortError');
      await sleep(Math.min(250,rateLimitUntil-Date.now()));
    }
    checkCancelled();
    if(signal&&signal.aborted)throw signal.reason||new DOMException('The operation was aborted.','AbortError');
  }
  async function authFetch(url, attempt = 0, accountId = null, allowAccountFallback = true, fetchOptions = {}) {
    checkCancelled();
    const signal=fetchOptions.signal||(jobAbortController&&jobAbortController.signal);
    await waitForRateLimit(signal);
    checkCancelled();
    const session = await getSession(false,signal);
    const headers = {Accept:'*/*'};
    if (session.accessToken) headers.Authorization = `Bearer ${session.accessToken}`;
    if (accountId) headers['ChatGPT-Account-ID'] = accountId;
    Object.assign(headers, fetchOptions.headers || {});
    const diagnosticUrl=String(url).split(/[?#]/)[0];
    const requestOptions={credentials:'include',cache:'no-store',...fetchOptions,headers,signal};
    let res = await pageFetch(url, requestOptions);
    checkCancelled();
    if (res.status === 429) {
      const serverDelay=retryAfterMs(res);
      const delayMs=serverDelay==null?Math.min(5000*2**attempt,120000):serverDelay;
      rateLimitUntil=Math.max(rateLimitUntil,Date.now()+delayMs);
      diag(attempt<6?'api.retry':'api.retry_exhausted',{status:429,attempt:attempt+1,max_retries:6,delay_ms:delayMs,retry_after:res.headers&&res.headers.get('Retry-After'),url:diagnosticUrl});
      if(attempt<6)return authFetch(url,attempt+1,accountId,allowAccountFallback,fetchOptions);
    }
    if (res.status === 401 && attempt === 0) { await getSession(true,signal); return authFetch(url, 1, accountId, allowAccountFallback, fetchOptions); }
    // On some personal/Business accounts, the explicit account header may be
    // rejected even though the cookie already points to the correct workspace. Retry without it.
    if (accountId && allowAccountFallback && (res.status === 403 || res.status === 404)) {
      const h2 = {...headers}; delete h2['ChatGPT-Account-ID'];
      const fallback = await pageFetch(url, {...requestOptions,headers:h2});
      if (fallback.ok) { setCapability('account_header_fallback', 'available', 'Request succeeded without ChatGPT-Account-ID.'); return fallback; }
    }
    if (!res.ok) { const e = new Error(`HTTP ${res.status} sur ${diagnosticUrl}`); e.status = res.status; diag('api.error',{status:res.status,url:diagnosticUrl}); throw e; }
    return res;
  }
  const apiGet = async (path, accountId = null) => (await authFetch(path, 0, accountId)).json();
  async function tryApiGet(path, accountId = null, capability = null) {
    try { const data = await apiGet(path, accountId); if (capability) setCapability(capability, 'available'); return {ok:true,data,status:200}; }
    catch (e) { checkCancelled(); if (capability) setCapability(capability, 'unavailable', e.message); return {ok:false,data:null,status:e.status||0,error:e}; }
  }

  function b64ToBytes(b64) {
    const bin=atob(b64), out=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++) out[i]=bin.charCodeAt(i);
    return out;
  }

  async function resolveAsset(fileId, convId, accountId) {
    const id = String(fileId || '').replace(/^file-service:\/\//, '');
    const variants = [
      {endpoint:'files/download?inline=false',path:`/backend-api/files/download/${encodeURIComponent(id)}?conversation_id=${encodeURIComponent(convId)}&inline=false`},
      {endpoint:'files/download',path:`/backend-api/files/download/${encodeURIComponent(id)}?conversation_id=${encodeURIComponent(convId)}`},
      {endpoint:'files/id/download',path:`/backend-api/files/${encodeURIComponent(id)}/download?conversation_id=${encodeURIComponent(convId)}`}
    ];
    let last = null;
    for (let index=0;index<variants.length;index++) {
      checkCancelled();
      const {endpoint,path}=variants[index];
      const r = await tryApiGet(path, accountId, 'file_asset_download');
      if (!r.ok) {
        last = r.error;
        diag('asset.resolve.attempt',{number:index+1,endpoint,http_status:r.status||r.error&&r.error.status||null,result:'request_failed',error_code:r.error&&r.error.code||(r.status?`http_${r.status}`:(r.error&&r.error.name||'request_error').toLowerCase())});
        continue;
      }
      const u = r.data && (r.data.download_url || r.data.url || r.data.signed_url);
      if (u) {
        let host=null; try { host=new URL(u,location.origin).hostname; } catch(_) {}
        diag('asset.resolve.attempt',{number:index+1,endpoint,http_status:r.status||200,result:'download_url_found',host});
        return new URL(u, location.origin).href;
      }
      const error=new Error('Asset response has no download URL'); error.code='asset_missing_download_url';
      diag('asset.resolve.attempt',{number:index+1,endpoint,http_status:r.status||200,result:'download_url_missing',error_code:error.code});
      last=error;
    }
    diag('asset.resolve.failed',{attempts:variants.length,last_http_status:last&&last.status||null,last_error_code:last&&last.code||(last&&last.status?`http_${last.status}`:'asset_resolve_failed')});
    throw last || new Error('Download URL is missing');
  }

  function candidateDiagnostic(candidate) {
    if (typeof candidate !== 'string') return {source_kind:'invalid'};
    if (candidate.startsWith('sandbox:')) return {source_kind:'sandbox'};
    if (candidate.startsWith('asset:')) return {source_kind:'asset'};
    try { const url=new URL(candidate,location.origin); return {source_kind:url.origin===location.origin?'chatgpt_url':'external_url',host:url.hostname||null}; }
    catch(_) { return {source_kind:'invalid'}; }
  }

  function fileExtensionHint(name) {
    const match=String(name||'').match(/\.([a-z0-9]{1,8})$/i);
    return match?match[1].toLowerCase():null;
  }

  async function fetchSandboxBytes(convId, messageId, sandboxPath, accountId) {
    if (!sandboxPath) throw new Error('sandbox_path absent');
    const conversationId=String(convId||'').trim();
    if (!conversationId) {
      const error=new Error('Sandbox download requires a conversation ID, but none was available.');
      error.code='sandbox_missing_conversation_id';
      diag('sandbox.download.skipped',{reason:error.code,file_context_present:!!messageId});
      throw error;
    }
    const cleanSandboxPath=String(sandboxPath).replace(/^sandbox:/,'').trim();
    if (!cleanSandboxPath) throw new Error('sandbox_path absent');
    const qs = new URLSearchParams({sandbox_path:cleanSandboxPath});
    if (messageId) qs.set('message_id', messageId);
    const base = `/backend-api/conversation/${encodeURIComponent(conversationId)}`;
    const variants = [
      {endpoint:'download_from_sandbox/v2',path:`${base}/download_from_sandbox/v2?${qs}`},
      {endpoint:'interpreter/download',path:`${base}/interpreter/download?${qs}`},
      {endpoint:'download_from_sandbox',path:`${base}/download_from_sandbox?${qs}`}
    ];
    let last = null;
    const attempts=[];
    for (let index=0;index<variants.length;index++) {
      const {endpoint,path}=variants[index];
      const attempt={number:index+1,endpoint,file_context_present:!!messageId};
      try {
        const res = await authFetch(path, 0, accountId);
        const type = res.headers.get('content-type') || '';
        attempt.endpoint_http_status=res.status;
        attempt.http_status=res.status;
        attempt.mime_type=type.split(';')[0].trim().toLowerCase()||null;
        attempt.header_length_bytes=Number(res.headers.get('content-length'))||null;
        if (!res.ok) {
          const error=new Error(`HTTP ${res.status}`);
          error.status=res.status;
          throw error;
        }
        if (/application\/json/i.test(type)) {
          const data = await res.json();
          const u = data && (data.download_url || data.url || data.signed_url);
          if (!u) { const error=new Error('Sandbox response has no download_url'); error.code='sandbox_missing_download_url'; throw error; }
          const out = await fetchBytes(u, accountId);
          attempt.download_http_status=out.status||null;
          attempt.received_bytes=out.bytes.byteLength;
          attempt.result='downloaded';
          attempts.push(attempt);
          diag('sandbox.download.attempt',attempt);
          setCapability('sandbox_download', 'available', endpoint);
          return {...out,download:{source:'sandbox',endpoint,http_status:out.status||res.status,endpoint_http_status:res.status,endpoint_content_type:type.split(';')[0].trim().toLowerCase()||null,endpoint_content_length:attempt.header_length_bytes,content_type:out.type||type,content_length:out.contentLength||null,received_bytes:out.bytes.byteLength,attempts:attempts.length,endpoint_attempts:attempts.map(({number,endpoint,http_status,endpoint_http_status,download_http_status,mime_type,header_length_bytes,received_bytes,error_code,result})=>({number,endpoint,http_status,endpoint_http_status,download_http_status,mime_type,header_length_bytes,received_bytes,error_code,result}))}};
        }
        if(/^text\/html\b/i.test(type) && !/\.html?$/i.test(cleanSandboxPath)){
          const error=new Error('Expected a file but received an HTML page.');
          error.code='download_content_type_mismatch';
          throw error;
        }
        const {bytes}=await readMediaResponse(res);
        if (!bytes.length) throw new Error('Fichier sandbox vide');
        attempt.received_bytes=bytes.byteLength;
        attempt.result='downloaded';
        attempts.push(attempt);
        diag('sandbox.download.attempt',attempt);
        setCapability('sandbox_download', 'available', endpoint);
        return {type,bytes,status:res.status,contentLength:attempt.header_length_bytes,download:{source:'sandbox',endpoint,http_status:res.status,endpoint_http_status:res.status,endpoint_content_type:type.split(';')[0].trim().toLowerCase()||null,endpoint_content_length:attempt.header_length_bytes,content_type:type,content_length:attempt.header_length_bytes,received_bytes:bytes.byteLength,attempts:attempts.length,endpoint_attempts:attempts.map(({number,endpoint,http_status,endpoint_http_status,download_http_status,mime_type,header_length_bytes,received_bytes,error_code,result})=>({number,endpoint,http_status,endpoint_http_status,download_http_status,mime_type,header_length_bytes,received_bytes,error_code,result}))}};
      } catch (e) {
        checkCancelled();
        if(e.status&&attempt.endpoint_http_status)attempt.download_http_status=e.status;
        else attempt.http_status=e.status||attempt.http_status||null;
        attempt.error_code=e.code||(e.status?`http_${e.status}`:(e.name||'download_error').toLowerCase());
        attempt.result='failed';
        attempts.push(attempt);
        diag('sandbox.download.attempt',attempt);
        last = e;
      }
    }
    diag('sandbox.download.failed',{attempts:attempts.length,file_context_present:!!messageId,last_http_status:last&&last.status||null,last_error_code:last&&last.code||(last&&last.status?`http_${last.status}`:'download_error')});
    setCapability('sandbox_download', 'unavailable', last && (last.code||`HTTP ${last.status||'error'}`));
    throw last || new Error('Sandbox download unavailable');
  }

  function completeTransfer(result) {
    // All media GETs request the entire resource. Fetch transparently decodes
    // compression, so only compare byte counts for identity responses.
    const {status, contentLength, encoding, bytes}=result;
    if(status===206 || (contentLength!=null && (!encoding || encoding==='identity') && bytes.byteLength!==contentLength)){
      const error=new Error('The server returned an incomplete file.');
      error.code='incomplete_transfer';
      error.status=status;
      error.received=bytes.byteLength;
      throw error;
    }
    return result;
  }

  async function readMediaResponse(res) {
    return completeTransfer({
      type:res.headers.get('content-type')||'', status:res.status,
      contentLength:Number(res.headers.get('content-length'))||null,
      encoding:res.headers.get('content-encoding'),
      bytes:new Uint8Array(await res.arrayBuffer())
    });
  }

  async function fetchBytes(url, accountId = null) {
    const u = new URL(url, location.origin);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Unsupported asset URL protocol');
    const local=u.origin===location.origin;
    for(let attempt=1; ;attempt++){
      checkCancelled();
      try{
        let result;
        if(local){
          const res=await authFetch(u.href,0,accountId);
          result=await readMediaResponse(res);
        }else{
          const r=await api.runtime.sendMessage({type:'cgx-fetch',url:u.href});
          if(!r?.ok){
            const error=new Error(r?.error||'Download failed');
            error.status=r?.status||null;
            error.code=r?.code;
            throw error;
          }
          result=completeTransfer({type:r.type||'',bytes:b64ToBytes(r.data),status:r.status||null,contentLength:r.contentLength||null,encoding:r.encoding});
        }
        result.attempts=attempt;
        return result;
      }catch(error){
        checkCancelled();
        const transient=['incomplete_transfer','network_timeout','network_error'].includes(error.code)
          || [408,500,502,503,504].includes(error.status) || (local && error.name==='TypeError');
        if(!transient || attempt>=3)throw error;
        diag('media.retry',{attempt,http_status:error.status||null,bytes_received:error.received||0,reason:error.code||error.name});
        await jobSleep(250*attempt);
      }
    }
  }

  function cleanFilename(name, fallback='file') {
    const s=String(name||fallback).replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').trim() || fallback;
    const suffix=s.match(/\.[a-z0-9]{1,8}$/i)?.[0] || '';
    return Array.from(s.slice(0,s.length-suffix.length)).slice(0,180-suffix.length).join('')+suffix;
  }

  function attachmentName(file, fallback) {
    // A sandbox link's label may be "Download" or end in a version number.
    // Keep the label in the document but use the actual basename on disk.
    const base=String(file.sandboxPath||'').split(/[\\/]/).pop();
    return cleanFilename(fileExtensionHint(base) ? base : file.name, fallback);
  }

  function extensionFor(type,url,name='') {
    const t=String(type||'').split(';')[0].trim().toLowerCase();
    if (MIME_EXT[t]) return MIME_EXT[t];
    const m=String(name||url).match(/\.([a-z0-9]{1,8})(?:[?#]|$)/i);
    return m ? m[1].toLowerCase() : 'bin';
  }

  // Read only indexed bytes. In Firefox a page fetch can return a wrapped
  // buffer whose typed-array methods or iterator are inaccessible here.
  function ascii(bytes,start,end) {
    let text='';
    for(let i=start;i<end && i<bytes.length;i++) text+=String.fromCharCode(bytes[i]);
    return text;
  }

  function signatureKind(bytes) {
    if(bytes[0]===0x89 && ascii(bytes,1,8)==='PNG\r\n\x1a\n')return 'png';
    if(bytes[0]===0xff && bytes[1]===0xd8 && bytes[2]===0xff)return 'jpeg';
    if(bytes[0]===0x47 && ['GIF87a','GIF89a'].includes(ascii(bytes,0,6)))return 'gif';
    if(ascii(bytes,0,4)==='RIFF' && ascii(bytes,8,12)==='WEBP')return 'webp';
    if(ascii(bytes,0,5)==='%PDF-')return 'pdf';
    if(bytes.length>=4 && bytes[0]===0x50 && bytes[1]===0x4b && [3,5,7].includes(bytes[2]))return 'zip';
    return null;
  }

  function sniffMime(bytes) {
    const kind=signatureKind(bytes);
    if(kind && kind!=='zip')return EXT_MIME[kind];
    if(bytes.length>=12&&ascii(bytes,4,8)==='ftyp'&&/^(?:avif|avis)$/.test(ascii(bytes,8,12)))return 'image/avif';
    if(kind==='zip'){
      // Office documents are ZIP containers. Read central-directory filenames
      // to distinguish DOCX/XLSX/PPTX from an ordinary ZIP without unpacking it.
      for(let i=0;i+46<=bytes.length;i++){
        if(bytes[i]!==0x50 || bytes[i+1]!==0x4b || bytes[i+2]!==1 || bytes[i+3]!==2)continue;
        const u16=offset=>bytes[i+offset] | (bytes[i+offset+1]<<8);
        const nameLength=u16(28),extraLength=u16(30),commentLength=u16(32);
        if(i+46+nameLength+extraLength+commentLength>bytes.length)continue;
        const name=nameLength<='ppt/presentation.xml'.length ? ascii(bytes,i+46,i+46+nameLength) : '';
        if(name==='word/document.xml')return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        if(name==='xl/workbook.xml')return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        if(name==='ppt/presentation.xml')return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
        i+=45+nameLength+extraLength+commentLength;
      }
      return 'application/zip';
    }
    const prefix=ascii(bytes,0,512).replace(/^\uFEFF/,'').trimStart();
    if(/^(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(prefix))return 'image/svg+xml';
    return '';
  }

  function validateDownloadedFile(bytes,type,name,url,expectedSize=null,expectedKind=null) {
    const mime=String(type||'').split(';')[0].trim().toLowerCase();
    let path=''; try { path=new URL(url,location.origin).pathname.toLowerCase(); } catch(_) {}
    const ext=(String(name||'').match(/\.([a-z0-9]{1,8})$/i)||path.match(/\.([a-z0-9]{1,8})$/i)||[])[1]?.toLowerCase()||'';
    const sniffedKind=signatureKind(bytes);
    const kindByExtension={pdf:'pdf',png:'png',jpg:'jpeg',jpeg:'jpeg',zip:'zip',gif:'gif',webp:'webp'};
    const kindByMime={'application/pdf':'pdf','image/png':'png','image/jpeg':'jpeg','application/zip':'zip','application/x-zip-compressed':'zip','image/gif':'gif','image/webp':'webp'};
    const kind=kindByExtension[ext]||kindByMime[mime]||sniffedKind;
    const imageExpected=expectedKind==='image';
    const signatureValid=kind ? sniffedKind===kind : null;
    const isHtml=/^text\/html(?:$|;)/i.test(mime);
    const isJson=/^application\/(?:[a-z0-9.-]+\+)?json$/i.test(mime);
    const htmlOrJsonError=(isHtml&&ext!=='html')||(isJson&&ext!=='json');
    const nonImageResponse=imageExpected&&!/^image\//i.test(mime)&&!['png','jpeg','gif','webp'].includes(kind);
    if (htmlOrJsonError||nonImageResponse) {
      const error=new Error(`Downloaded content type ${mime||'unknown'} does not match the expected ${imageExpected?'image':kind||'file'} content.`);
      error.code='download_content_type_mismatch';
      throw error;
    }
    if (signatureValid===false) {
      const error=new Error(`Downloaded bytes do not match the expected ${kind} file signature.`);
      error.code='download_signature_mismatch';
      throw error;
    }
    const hasExpectedSize=expectedSize!==undefined&&expectedSize!==null&&expectedSize!==''&&Number.isSafeInteger(Number(expectedSize))&&Number(expectedSize)>=0;
    const sizeMatch=hasExpectedSize?bytes.byteLength===Number(expectedSize):null;
    if (sizeMatch===false) {
      const error=new Error(`Downloaded file size (${bytes.byteLength} bytes) does not match the reliable metadata size (${Number(expectedSize)} bytes).`);
      error.code='download_size_mismatch';
      throw error;
    }
    return {signature_valid:signatureValid,size_match:sizeMatch,expected_bytes:sizeMatch===null?null:Number(expectedSize)};
  }
  const errorHttpStatus=(error)=>error&&error.status||Number(String(error&&error.message||'').match(/\bHTTP\s+(\d{3})\b/i)?.[1])||null;

  function mimeFor(type, url='', name='') {
    const t=String(type||'').split(';')[0].trim().toLowerCase();
    if (t && t !== 'application/octet-stream' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(t)) return t;
    const ext=extensionFor('', url, name);
    return EXT_MIME[ext] || (t || 'application/octet-stream');
  }

  function bytesToBase64(bytes) {
    // Chaque bloc non final a une taille multiple de 3 : ses fragments Base64 peuvent
    // concatenated without invalid intermediate padding. This limits peak memory usage.
    const chunk=3*8192; let out='';
    for(let i=0;i<bytes.length;i+=chunk){
      const end=Math.min(i+chunk,bytes.length);
      let part='';
      for(let j=i;j<end;j++) part+=String.fromCharCode(bytes[j]);
      out+=btoa(part);
    }
    return out;
  }

  function dataUri(file) {
    const bytes=file.content instanceof Uint8Array ? file.content : new Uint8Array(file.content);
    return `data:${mimeFor(file.mime,'',file.name)};base64,${bytesToBase64(bytes)}`;
  }

  function yamlValue(value) {
    return JSON.stringify(String(value ?? '').replace(/\r?\n/g, ' ').trim());
  }

  function joplinDate(value) {
    if (value == null || value === '') return null;
    const date = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  function localAssetLink(path) {
    return path.replace(/[%#\s()]/g, c=>c==='('?'%28':c===')'?'%29':encodeURIComponent(c));
  }

  function embedAssetsInMarkdown(markdown, assetFiles, prefix='', modern=false, conv=null, source={}) {
    let out=String(markdown||'');
    // Les documents de branche peuvent utiliser ../images/... alors que le document principal
    // utilise images/.... On remplace les deux formes, ainsi que ./... .
    if (!modern) {
      const entries=[];
      for(const f of assetFiles){
        let rel=f.name;
        if(prefix && rel.startsWith(prefix)) rel=rel.slice(prefix.length);
        if(!/^(?:images|files)\//.test(rel)) continue;
        entries.push({rel:localAssetLink(rel),uri:dataUri(f)});
      }
      entries.sort((a,b)=>b.rel.length-a.rel.length);
      const code=CGX.protectCode(out);
      out=code.text;
      for(const {rel,uri} of entries){
        for(const candidate of [`../${rel}`,`./${rel}`,rel]) out=out.split(candidate).join(uri);
      }
      return code.restore(out);
    }
    const title = conv && conv.title ? conv.title : 'Untitled';
    const created = joplinDate(conv && conv.create_time);
    const updated = joplinDate(conv && conv.update_time);
    const conversationId = conv && (conv.conversation_id || conv.id);
    const sourceUrl = conversationId ? `https://chatgpt.com/c/${encodeURIComponent(conversationId)}` : '';
    const header = [
      '---',
      `title: ${yamlValue(title)}`,
      ...(created ? [`created: ${created}`] : []),
      ...(updated ? [`updated: ${updated}`] : []),
      ...(sourceUrl ? [`source: ${yamlValue(sourceUrl)}`] : []),
      'author: "ChatGPT"',
      'tags:',
      '  - chatgpt',
      '  - export',
      '  - joplin',
      '---',
      '',
    ].join('\n');
    const body = out.replace(/^# [^\r\n]*(?:\r?\n){1,2}/, '');
    return header+body;
  }

  async function collectImages(ctx, convId, enabled, prefix, accountId, onProgress=null) {
    const map=new Map(), files=[]; let failed=0;
    if(!enabled&&ctx.images.length) diag('image.download.skipped',{count:ctx.images.length,reason:'option_disabled'});
    for (let i=0;i<ctx.images.length;i++) {
      checkCancelled();
      const img=ctx.images[i]; let target=null;
      if (enabled) for (let candidateIndex=0;candidateIndex<img.candidates.length;candidateIndex++) {
        const cand=img.candidates[candidateIndex];
        const candidateInfo=candidateDiagnostic(cand);
        let fetched=null, bytes=null, type=null, stage='fetch';
        diag('image.download.candidate.start',{index:i+1,candidate_index:candidateIndex+1,candidate_count:img.candidates.length,...candidateInfo});
        try {
          const url=cand.startsWith('asset:') ? await resolveAsset(cand.slice(6),convId,accountId) : cand;
          fetched=await fetchBytes(url, accountId); bytes=fetched.bytes;
          stage='inspect';
          const responseType=fetched.type||'';
          type=/^application\/octet-stream(?:$|;)/i.test(responseType)||!responseType?sniffMime(bytes)||responseType:responseType;
          if (!bytes.length) throw new Error('Empty file');
          const ext=extensionFor(type,url);
          const name=`images/img-${String(i+1).padStart(3,'0')}.${ext}`;
          stage='validate';
          const integrity=validateDownloadedFile(bytes,type,name,url,null,'image');
          diag('image.download.candidate.complete',{index:i+1,candidate_index:candidateIndex+1,...candidateInfo,http_status:fetched.status||null,mime_type:String(type||'').split(';')[0].trim().toLowerCase()||null,bytes_received:bytes.byteLength,signature_valid:integrity.signature_valid});
          files.push({name:prefix+name,content:bytes,mime:mimeFor(type,url,name),download:{source:cand.startsWith('asset:')?'asset':'url',http_status:fetched.status||null,content_type:type||null,content_length:fetched.contentLength||null,received_bytes:bytes.byteLength,attempts:fetched.attempts||1},integrity}); target=name; break;
        } catch(e) {
          checkCancelled(); const status=errorHttpStatus(e);
          diag('image.download.candidate.failed',{index:i+1,candidate_index:candidateIndex+1,...candidateInfo,stage,http_status:status||fetched?.status||null,mime_type:String(type||fetched&&fetched.type||'').split(';')[0].trim().toLowerCase()||null,bytes_received:bytes?.byteLength||e.received||0,error_code:e.code||(status?`http_${status}`:(e.name||'download_error').toLowerCase())});
        }
      }
      if (!target) {
        target=img.candidates.find(c=>CGX.isArchiveSafeUrl(c,true)) || '#image-non-recuperee';
        if(enabled) failed++;
        if(enabled) diag('image.download.exhausted',{index:i+1,candidate_count:img.candidates.length});
      }
      map.set(img.ph,CGX.stripUrlTracking(target));
      if(onProgress) onProgress(i+1,ctx.images.length);
    }
    return {map,files,failed};
  }

  async function collectFiles(ctx, convId, enabled, prefix, accountId, onProgress=null) {
    const map=new Map(), files=[], contentPaths=new Map(); let failed=0;
    if(!enabled&&ctx.files.length) diag('file.download.skipped',{count:ctx.files.length,reason:'option_disabled'});
    for (let i=0;i<ctx.files.length;i++) {
      checkCancelled();
      const f=ctx.files[i]; let target=null;
      if (enabled) for (let candidateIndex=0;candidateIndex<f.candidates.length;candidateIndex++) {
        const cand=f.candidates[candidateIndex];
        const candidateInfo=candidateDiagnostic(cand);
        let type=null, bytes=null, url=cand, fetched=null, stage='fetch';
        diag('file.download.candidate.start',{index:i+1,candidate_index:candidateIndex+1,candidate_count:f.candidates.length,file_extension:fileExtensionHint(f.name),expected_size_present:f.expectedSize!==undefined&&f.expectedSize!==null,file_context_present:!!f.messageId,...candidateInfo});
        try {
        let download=null;
        if (cand.startsWith('sandbox:')) {
          fetched=await fetchSandboxBytes(convId,f.messageId,f.sandboxPath||cand.slice(8),accountId);
          ({type,bytes,download}=fetched);
        }
        else {
          url=cand.startsWith('asset:') ? await resolveAsset(cand.slice(6),convId,accountId) : cand;
          fetched=await fetchBytes(url, accountId);
          ({type,bytes}=fetched);
        }
        if(!bytes.length) throw new Error('Empty file');
        stage='inspect';
        const hintedMime=String(f.mime||'').split(';')[0].trim().toLowerCase();
        const sniffedMime=sniffMime(bytes);
        const responseMime=String(type||'').split(';')[0].trim().toLowerCase();
        const sniffedOffice=sniffedMime.startsWith('application/vnd.openxmlformats-officedocument.');
        if (sniffedMime&&(!responseMime||responseMime==='application/octet-stream'||(sniffedOffice&&responseMime==='application/zip'))) type=sniffedMime;
        else if ((!responseMime||responseMime==='application/octet-stream')&&hintedMime) type=hintedMime;
        let name=attachmentName(f,`file-${i+1}`);
        const namedExtension=fileExtensionHint(name);
        const detectedExtension=extensionFor(type,url,name);
        if (!namedExtension) name += '.' + detectedExtension;
        else if (/^\d+$/.test(namedExtension) && MIME_EXT[sniffedMime]) name += '.' + MIME_EXT[sniffedMime];
        else if (namedExtension==='bin' && detectedExtension!=='bin') name=name.replace(/\.bin$/i,`.${detectedExtension}`);
        name=`files/${String(i+1).padStart(3,'0')}-${name}`;
        stage='validate';
        const integrity=validateDownloadedFile(bytes,type,name,url,f.expectedSize);
        diag('file.download.candidate.fetched',{index:i+1,candidate_index:candidateIndex+1,file_extension:fileExtensionHint(f.name),...candidateInfo,http_status:fetched&&fetched.status||null,mime_type:String(type||'').split(';')[0].trim().toLowerCase()||null,bytes_received:bytes.byteLength,signature_valid:integrity.signature_valid,size_match:integrity.size_match});
        stage='hash';
        const contentHash=await sha256Hex(bytes);
        const existingPath=contentPaths.get(contentHash);
        if(existingPath){target=existingPath;diag('file.download.deduplicated',{index:i+1,candidate_index:candidateIndex+1,bytes_received:bytes.byteLength});break;}
        download=download||{source:cand.startsWith('asset:')?'asset':'url',http_status:fetched&&fetched.status||null,content_type:type||null,content_length:fetched&&fetched.contentLength||null,received_bytes:bytes.byteLength,attempts:fetched.attempts||1};
        files.push({name:prefix+name,content:bytes,mime:mimeFor(type,url,name),download,integrity}); contentPaths.set(contentHash,name); target=name; break;
        } catch(e) {
          checkCancelled();
          const status=errorHttpStatus(e);
          diag('file.download.candidate.failed',{index:i+1,candidate_index:candidateIndex+1,file_extension:fileExtensionHint(f.name),...candidateInfo,stage,http_status:status||fetched?.status||null,mime_type:String(type||fetched&&fetched.type||'').split(';')[0].trim().toLowerCase()||null,bytes_received:bytes?.byteLength||e.received||0,error_code:e.code||(status?`http_${status}`:(e.name||'download_error').toLowerCase())});
        }
      }
      if (!target) {
        target=f.candidates.find(c=>/^https?:/.test(c) && CGX.isArchiveSafeUrl(c)) || f.candidates.find(c=>c.startsWith('sandbox:')) || '#file-not-downloaded';
        if(enabled) failed++;
        if(enabled) diag('file.download.exhausted',{index:i+1,candidate_count:f.candidates.length,file_extension:fileExtensionHint(f.name),file_context_present:!!f.messageId,sandbox_path_present:!!f.sandboxPath});
      }
      map.set(f.ph,CGX.stripUrlTracking(target));
      if(onProgress) onProgress(i+1,ctx.files.length);
    }
    return {map,files,failed};
  }

  function fill(text,map,html=false) {
    const code=CGX.protectCode(text,{html});
    return code.restore(code.text.replace(/CGX(?:IMG|FILE|SVG)\d+Z/g,ph=>{
      const raw=map.get(ph)||'#';
      const target=/^(?:\.\.\/)?(?:files|images)\//.test(raw)?localAssetLink(raw):raw;
      if (html) return CGX.isSafeExportUrl(target) ? CGX.escapeHtml(target) : '#';
      // Markdown question cards also put asset URLs into quoted HTML attributes.
      return target.replace(/["<>]/g,c=>encodeURIComponent(c));
    }));
  }

  async function localizeEmbeddedImages(documents, prefix, enabled, accountId, onProgress=null) {
    if (!enabled) return {documents,files:[],failed:0};
    const urls=new Set();
    for (const d of documents) {
      const html=/\.html$/i.test(d.name);
      if (html && typeof DOMParser !== 'undefined') {
        try {
          const doc = new DOMParser().parseFromString(d.content, 'text/html');
          for (const el of doc.querySelectorAll('img[src]')) if (/^https?:/i.test(el.getAttribute('src')||'') && CGX.isArchiveSafeUrl(el.getAttribute('src')||'')) urls.add(el.getAttribute('src'));
          continue;
        } catch(_) {}
      }
      const {text}=CGX.protectCode(d.content,{html});
      for (const m of text.matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+(?:\([^)]*\)[^\s)]*)?)\)/g)) if (CGX.isArchiveSafeUrl(m[1])) urls.add(m[1]);
      for (const m of text.matchAll(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/gi)) if (CGX.isArchiveSafeUrl(m[1])) urls.add(m[1]);
    }
    const repl=new Map(), files=[]; let failed=0, n=0;
    for (const url of urls) {
      checkCancelled();
      try {
        const fetched=await fetchBytes(url, accountId), bytes=fetched.bytes;
        const responseType=fetched.type||'';
        const type=/^application\/octet-stream(?:$|;)/i.test(responseType)||!responseType?sniffMime(bytes)||responseType:responseType;
        const ext=extensionFor(type,url);
        const name=`images/embedded-${String(++n).padStart(3,'0')}.${ext}`;
        const integrity=validateDownloadedFile(bytes,type,name,url,null,'image');
        files.push({name:prefix+name,content:bytes,mime:mimeFor(type,url,name),download:{source:'embedded-image-url',http_status:fetched.status||null,content_type:type||null,content_length:fetched.contentLength||null,received_bytes:bytes.byteLength,attempts:fetched.attempts||1},integrity}); repl.set(url,name);
      } catch(e) { checkCancelled(); failed++; const status=errorHttpStatus(e); diag('image.download.candidate.failed',{index:n+failed,http_status:status,error_code:e.code||(status?`http_${status}`:(e.name||'download_error').toLowerCase())}); }
      if(onProgress) onProgress(repl.size+failed,urls.size);
    }
    const replacements = new Map(repl);
    for (const [url, path] of repl) replacements.set(CGX.escapeHtml(url), path);
    const localized=replacements.size ? documents.map(d=>{
      const code=CGX.protectCode(d.content,{html:/\.html$/i.test(d.name)});
      const content=[...replacements].reduce((s,[a,b])=>s.split(a).join(b),code.text);
      return {...d,content:code.restore(content)};
    }) : documents;
    return {documents:localized,files,failed};
  }

  const plainSearch = (turns) => turns.map(t => t.md.join('\n')).join('\n').replace(/[`*_>#\[\]()|]/g,' ').replace(/\s+/g,' ').trim();

  function conversationMetadata(conv, turns, source={}, branchCount=1, opts={}) {
    return {
      schema_version:2,
      conversation_id:conv.conversation_id||conv.id||null,
      title:conv.title||'Untitled',
      created_at:conv.create_time||null,
      updated_at:conv.update_time||null,
      exported_at:new Date().toISOString(),
      message_count:turns.length,
      branch:'current', branch_count:branchCount,
      project_id:source.projectId||null, project_title:source.projectTitle||null,
      archived:!!source.archived, shared:!!source.shared, share_id:source.shareId||null,
      ...(source.dot?{source_type:'dot_dom',partial_source:'Messages rendered in the current Dot view; hidden, virtualized, or unloaded turns may be missing.'}:{}),
      workspace_id:source.accountId||null,
      export_formats:{markdown:!!opts.md,html:!!opts.html,embedded_markdown:!!opts.embeddedMd,raw_json:!!opts.json,thinking_summaries:!!opts.thinking},
      capability_snapshot: capabilitySnapshot()
    };
  }

  async function exportConversation(convId, opts, prefix, source={}, convOverride=null, onProgress=null) {
    checkCancelled();
    const report=(percent,label)=>{if(onProgress)onProgress(percent,label);};
    const accountId=source.accountId||null;
    report(3,'Reading conversation…');
    let conv=convOverride || await apiGet(`/backend-api/conversation/${convId}`, accountId);
    checkCancelled();
    if (conv && conv.conversation) conv=conv.conversation;
    conv.conversation_id=conv.conversation_id||conv.id||convId;
    report(10,'Preparing messages…');
    const ctx=CGX.createContext();
    const currentTurns=CGX.buildTurns(conv,ctx,conv.current_node,opts);
    const leaves=opts.branches ? CGX.branchLeaves(conv) : [conv.current_node].filter(Boolean);
    const branchData=[];
    if (opts.branches && leaves.length>1) {
      let n=0;
      for (const nodeId of leaves) {
        if (nodeId===conv.current_node) continue;
        const turns=CGX.buildTurns(conv,ctx,nodeId,opts);
        if (turns.length) branchData.push({nodeId, n:++n, turns});
      }
    }

    const candidateStats=items=>{
      const sourceCounts={}; let candidates=0;
      for(const item of items) for(const candidate of item.candidates){
        candidates++;
        const kind=candidateDiagnostic(candidate).source_kind;
        sourceCounts[kind]=(sourceCounts[kind]||0)+1;
      }
      return {items:items.length,candidates,source_counts:sourceCounts};
    };
    diag('attachments.detected',{images:candidateStats(ctx.images),files:candidateStats(ctx.files),render:ctx.diagnostics||null});

    report(18,ctx.images.length?`Processing images (0/${ctx.images.length})…`:'No conversation images to download.');
    const imgs=await collectImages(ctx,conv.conversation_id,opts.images||opts.embeddedMd,prefix,accountId,(done,total)=>{
      report(18+Math.round(30*done/Math.max(total,1)),`Processing images (${done}/${total})…`);
    });
    report(50,ctx.files.length?`Processing files (0/${ctx.files.length})…`:'No attachments to download.');
    const sandboxConversationId=source.dot?(source.sandboxConversationId||null):conv.conversation_id;
    const atts=await collectFiles(ctx,sandboxConversationId,opts.files||opts.embeddedMd,prefix,accountId,(done,total)=>{
      report(50+Math.round(20*done/Math.max(total,1)),`Processing files (${done}/${total})…`);
    });
    const allMap=new Map([...imgs.map,...atts.map]);
    ctx.diagrams.forEach((svg,index)=>{
      const name='images/diagram-'+String(index+1).padStart(3,'0')+'.svg';
      imgs.files.push({name:prefix+name,mime:'image/svg+xml',content:new TextEncoder().encode(svg)});
      allMap.set('CGXSVG'+index+'Z',name);
    });
    report(72,'Rendering conversation…');
    const base=CGX.safeName(conv); let docs=[];
    // In a history export, keep the main document next to its metadata and
    // give it the same basename as the conversation folder.
    const folderName = prefix ? prefix.replace(/\/+$/,'').split('/').pop() : base;
    const mainName = folderName || base;
    if(opts.md||opts.embeddedMd) docs.push({name:`${prefix}${mainName}.md`,content:CGX.sanitizeMarkdownLinks(fill(CGX.toMarkdown(conv,currentTurns,opts),allMap))});
    if(opts.html) docs.push({name:`${prefix}${mainName}.html`,content:fill(CGX.toHtml(conv,currentTurns),allMap,true)});
    const branchMap=new Map([...allMap].map(([key,target])=>[key,/^(?:files|images)\//.test(target)?'../'+target:target]));
    for (const b of branchData) {
      checkCancelled();
      const stem=`branches/branch-${String(b.n).padStart(3,'0')}-${String(b.nodeId).slice(0,8)}`;
      if(opts.md||opts.embeddedMd) docs.push({name:`${prefix}${stem}.md`,content:CGX.sanitizeMarkdownLinks(fill(CGX.toMarkdown({...conv,title:`${conv.title||'Untitled'} - branch ${b.n}`},b.turns,opts),branchMap))});
      if(opts.html) docs.push({name:`${prefix}${stem}.html`,content:fill(CGX.toHtml({...conv,title:`${conv.title||'Untitled'} - branch ${b.n}`},b.turns),branchMap,true)});
    }
    report(78,'Localizing embedded images…');
    const localized=await localizeEmbeddedImages(docs,prefix,opts.images||opts.embeddedMd,accountId,(done,total)=>{
      report(78+Math.round(10*done/Math.max(total,1)),`Localizing embedded images (${done}/${total})…`);
    }); docs=localized.documents;
    report(89,'Finalizing documents…');
    const assetFiles=[...imgs.files,...atts.files,...localized.files];
    if(opts.embeddedMd){
      const embedded=[];
      for(const d of docs){
        if(!/\.md$/i.test(d.name) || typeof d.content!=='string') continue;
        const name=d.name.replace(/\.md$/i,opts.modernEmbeddedMd?'.modern.joplin.md':'.embedded.md');
        embedded.push({name,content:embedAssetsInMarkdown(d.content,assetFiles,prefix,!!opts.modernEmbeddedMd,conv,source),mime:'text/markdown'});
      }
      docs.push(...embedded);
      if(!opts.md) docs=docs.filter(d=>!/\.md$/i.test(d.name)||/\.embedded\.md$/i.test(d.name));
    }
    const files=[...docs,...assetFiles];
    if(opts.json) files.push({name:`${prefix}${prefix?'raw':base}.json`,content:JSON.stringify(conv,null,2)});
    files.push({name:`${prefix}${prefix?'metadata':base+'.metadata'}.json`,content:JSON.stringify(conversationMetadata(conv,currentTurns,source,leaves.length||1,opts),null,2)});
    report(94,'Conversation prepared.');
    checkCancelled();
    const missingImages=(opts.images||opts.embeddedMd) ? ctx.diagnostics.image_parts_without_asset_id : 0;
    const missingFiles=(opts.files||opts.embeddedMd) ? ctx.diagnostics.file_parts_without_candidates+ctx.diagnostics.metadata_attachments_without_candidates : 0;
    return {conv,base,mainName,files,imageFailures:imgs.failed+localized.failed+missingImages,fileFailures:atts.failed+missingFiles, turns:currentTurns, branchCount:leaves.length||1};
  }

  async function download(filename,blob){
    checkCancelled();
    const startedAt=Date.now();
    const url=URL.createObjectURL(blob),a=document.createElement('a');
    try{
      a.href=url;a.download=filename;document.body.appendChild(a);a.click();
      const deadline=Date.now()+120000;
      while(Date.now()<deadline){
        checkCancelled();
        let result;
        try{result=await api.runtime.sendMessage({type:'cgx-download-status',filename,startedAt,blobUrl:url});}
        catch(error){result={ok:false,unavailable:true,error:error&&error.message||'Download status is unavailable.'};}
        if(result&&result.unavailable){allDownloadsVerified=false;return{verified:false};}
        if(!result||!result.ok){
          allDownloadsVerified=false;
          const error=new Error(`Browser download failed: ${(result&&result.error)||'the browser did not confirm that the file was saved.'}`);
          error.downloadFailure=true;
          throw error;
        }
        if(result.complete)return{verified:true};
        await jobSleep(500);
      }
      allDownloadsVerified=false;
      const error=new Error('The browser did not confirm the download within two minutes.');
      error.downloadFailure=true;
      throw error;
    }catch(error){
      allDownloadsVerified=false;
      throw error;
    }finally{
      a.remove();
      setTimeout(()=>URL.revokeObjectURL(url),30000);
    }
  }

  function exportFileStamp(){return new Date().toISOString().replace('T','_').replace(/[:.]/g,'-');}

  function jexId() {
    const raw = globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    return raw.replace(/[^a-f0-9]/gi, '').padEnd(32, '0').slice(0, 32).toLowerCase();
  }

  function stripFrontMatter(text) {
    return String(text || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').replace(/^(?:[ \t]*\r?\n)+/, '');
  }

  function buildJexEntries(conversation, files, parentId='') {
    const note = files.find(f => /\.modern\.joplin\.md$/i.test(f.name));
    if (!note) throw new Error('Modern Joplin note is missing.');
    const noteId = jexId();
    const resources = [];
    const now = new Date().toISOString();
    const code = CGX.protectCode(stripFrontMatter(note.content));
    let body = code.text;
    for (const file of files) {
      if (!/^(?:images|files)\//.test(file.name)) continue;
      const resourceId = jexId();
      const base = file.name.split('/').pop() || 'resource.bin';
      const ext = (base.match(/\.([a-z0-9]{1,12})$/i) || [,'bin'])[1].toLowerCase();
      const resourceName = `${resourceId}.${ext}`;
      const link = localAssetLink(file.name);
      const candidates = ["../" + link, "./" + link, link];
      for (const candidate of candidates) body = body.split(candidate).join(`:/` + resourceId);
      const mime = file.mime || 'application/octet-stream';
      const size = typeof file.content === 'string'
        ? new TextEncoder().encode(file.content).byteLength
        : file.content.byteLength;
      const resourceMetadata = [
        `title: ${base}`,
        `id: ${resourceId}`,
        `mime: ${mime}`,
        `file_extension: ${ext}`,
        `size: ${size}`,
        `created_time: ${now}`,
        `updated_time: ${now}`,
        'is_shared: 0',
        'share_id:',
        'encryption_cipher_text:',
        'encryption_applied: 0',
        'type_: 4'
      ].join('\n');
      resources.push({name:`${resourceId}.md`,content:resourceMetadata});
      resources.push({name:`resources/${resourceName}`,content:file.content});
    }
    const title = conversation.title || 'Untitled';
    const created = joplinDate(conversation.create_time) || new Date().toISOString();
    const updated = joplinDate(conversation.update_time) || created;
    const sourceUrl = `https://chatgpt.com/c/${encodeURIComponent(conversation.conversation_id || conversation.id || '')}`;
    const serialized = [
      title,
      '',
      code.restore(body),
      '',
      `id: ${noteId}`,
      `parent_id: ${parentId}`,
      `created_time: ${created}`,
      `updated_time: ${updated}`,
      'is_conflict: 0',
      'latitude: 0',
      'longitude: 0',
      'altitude: 0',
      'author: ChatGPT',
      `source_url: ${sourceUrl}`,
      'is_todo: 0',
      'todo_due: 0',
      'todo_completed: 0',
      'source: chatgpt',
      'source_application: chatgpt-markdown-export',
      'application_data:',
      'order: 0',
      `user_created_time: ${created}`,
      `user_updated_time: ${updated}`,
      'encryption_cipher_text:',
      'encryption_applied: 0',
      'markup_language: 1',
      'is_shared: 0',
      'share_id:',
      'conflict_original_id:',
      'type_: 1'
    ].join('\n');
    return [{name:`${noteId}.md`,content:serialized}, ...resources];
  }

  function buildJex(conversation, files) {
    return CGX_buildTar(buildJexEntries(conversation,files));
  }

  function jexNotebookEntry(id,title,noteCount){
    const now=new Date().toISOString();
    const serialized=[
      `id: ${id}`,'parent_id:',`title: ${title}`,
      `created_time: ${now}`,`updated_time: ${now}`,
      `user_updated_time: ${now}`,'share_id:','is_shared: 0',
      'deleted_time: 0',`note_count: ${noteCount}`,'type_: 2'
    ].join('\n');
    return{name:`${id}.md`,content:serialized};
  }
  function progressPercent(percent,label='',done=null,total=null){
    const value=Math.max(0,Math.min(100,Math.round(Number(percent)||0)));
    progressState={percent:value,label,done,total,updatedAt:Date.now()};
    if(label && (!activityState.length || activityState[activityState.length-1].label!==label)){
      activityState.push({label,at:Date.now()});
      if(activityState.length>8)activityState.shift();
    }
    diag('progress',{percent:value,label,done,total});
    for(const listener of progressListeners){try{listener(progressState);}catch(_){}}
    try{const message={type:'cgx-progress',percent:value,label,done,total,activity:activityState};if(liveFailureDetails.length!==lastProgressFailureCount){message.failures=liveFailureDetails;lastProgressFailureCount=liveFailureDetails.length;}Promise.resolve(api.runtime.sendMessage(message)).catch(()=>{});}catch(_){}
  }

  function currentTarget(){
    const dot=location.pathname.match(/^\/dots\/([A-Za-z0-9_~-]+)\/?$/);
    if(dot)return{type:'dot',dotId:dot[1]};
    // Conversation identifiers have historically been UUIDs, but the web app
    // can use opaque identifiers too. Shared links can also contain a route
    // namespace, e.g. /share/e/<id>. Detect the route structurally and use the
    // last sufficiently long path segment as the share identifier.
    let m=location.pathname.match(/\/c\/([A-Za-z0-9_-]{8,})(?:\/|$)/);
    if(m)return{type:'conversation',id:m[1]};
    const parts=location.pathname.split('/').filter(Boolean);
    const shareIndex=parts.indexOf('share');
    if(shareIndex>=0){
      const tail=parts.slice(shareIndex+1);
      const valid=part=>/^[A-Za-z0-9_-]{8,}$/.test(part||'');
      // Standard links are /share/<id>; newer shared-page variants can use
      // one namespace segment first, e.g. /share/e/<id>. Deliberately inspect
      // only these first two slots so trailing route fragments cannot be
      // mistaken for the conversation identifier.
      const id=valid(tail[0])?tail[0]:(valid(tail[1])?tail[1]:null);
      if(id)return{type:'share',id,shareRoute:id===tail[1]?tail[0]:null};
    }
    return null;
  }

  async function sha256Hex(content) {
    const bytes=typeof content==='string'?new TextEncoder().encode(content):content;
    const hash=await crypto.subtle.digest('SHA-256',bytes);
    return [...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('');
  }
  const sizeOf=(f)=>typeof f.content==='string'?new TextEncoder().encode(f.content).length:f.content.byteLength;
  const formatBytes=(n)=>n>=1073741824?`${(n/1073741824).toFixed(1)} Gio`:n>=1048576?`${(n/1048576).toFixed(1)} Mio`:n>=1024?`${(n/1024).toFixed(1)} Kio`:`${n} o`;

  async function addManifest(files, meta, checksums=true, onProgress=null) {
    const listing=[]; const total=files.length;
    for (let i=0;i<files.length;i++) {
      const f=files[i];
      const entry={path:f.name,size:sizeOf(f),mime_type:f.mime||null,sha256:checksums?await sha256Hex(f.content):null};
      if(f.download)entry.download=f.download;
      if(f.integrity)entry.integrity=f.integrity;
      listing.push(entry);
      if(onProgress) onProgress(i+1,total);
    }
    files.push({name:'manifest.json',content:JSON.stringify({...meta,files:listing},null,2)});
  }

  function conversationFromDom(targetId = null) {
    const nodes = [...document.querySelectorAll('[data-message-author-role="user"], [data-message-author-role="assistant"]')];
    if (!nodes.length) throw new Error('No visible messages found in the DOM.');
    const mapping = {}; let parent = null; let n = 0;
    for (const node of nodes) {
      const role = node.getAttribute('data-message-author-role');
      const host = node.closest('article') || node.closest('[data-testid^="conversation-turn"]') || node;
      let text = (node.innerText || host.innerText || '').trim();
      const extra = [];
      for (const a of host.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href') || ''; const label = (a.innerText || a.getAttribute('aria-label') || 'lien').trim();
        if (/^sandbox:/i.test(href) && !text.includes(href)) extra.push(`[${label || 'lien'}](${href})`);
        else if (/^https?:/i.test(href) && CGX.isArchiveSafeUrl(href) && !text.includes(href)) extra.push(`[${label || 'lien'}](${href})`);
      }
      for (const img of host.querySelectorAll('img[src]')) {
        const src = img.getAttribute('src') || ''; if (/^https?:/i.test(src) && CGX.isArchiveSafeUrl(src)) extra.push(`![${img.getAttribute('alt') || 'image'}](${src})`);
      }
      if (extra.length) text += `\n\n${extra.join('\n')}`;
      const id = host.getAttribute('data-message-id') || `dom-${++n}`;
      mapping[id] = {id,parent,children:[],message:{id,author:{role},create_time:null,content:{content_type:'text',parts:[text]},metadata:{dom_fallback:true}}};
      if (parent && mapping[parent]) mapping[parent].children.push(id); parent = id;
    }
    setCapability('dom_fallback', 'available', 'Conversation reconstruite depuis les messages visibles.');
    const conversationId=targetId||`dom-${Date.now()}`;
    return {id:conversationId,conversation_id:conversationId,title:document.title.replace(/\s*[|·-]\s*ChatGPT.*$/i,'')||'Conversation ChatGPT',create_time:null,update_time:null,current_node:parent,mapping};
  }

  function conversationFromDotDom() {
    const rows=[...document.querySelectorAll('main article.message-row')];
    const mapping={}; let parent=null, n=0;
    for(const host of rows){
      const body=host.firstElementChild||host;
      let text=(body.innerText||host.innerText||'').trim();
      const extra=[];
      for(const a of body.querySelectorAll('a[href]')){
        const href=a.getAttribute('href')||'',label=(a.innerText||a.getAttribute('aria-label')||'link').trim();
        if(/^sandbox:/i.test(href)&&!text.includes(href))extra.push(`[${label||'file'}](${href})`);
        else if(/^https?:/i.test(href)&&CGX.isArchiveSafeUrl(href)&&!text.includes(href))extra.push(`[${label||'link'}](${href})`);
      }
      for(const img of body.querySelectorAll('img[src]')){
        const src=img.getAttribute('src')||'';
        if(/^https?:/i.test(src)&&CGX.isArchiveSafeUrl(src))extra.push(`![${img.getAttribute('alt')||'image'}](${src})`);
      }
      if(extra.length)text+=`\n\n${extra.join('\n')}`;
      if(!text)continue;
      const id=host.getAttribute('data-message-id')||`dot-dom-${++n}`;
      const role=host.classList.contains('self')?'user':'assistant';
      mapping[id]={id,parent,children:[],message:{id,author:{role},create_time:null,content:{content_type:'text',parts:[text]},metadata:{dot_dom_fallback:true}}};
      if(parent&&mapping[parent])mapping[parent].children.push(id);
      parent=id;
    }
    if(!parent)throw new Error('No Dot message rows found in the DOM.');
    const conversationId=`dot-dom-${Date.now()}`;
    const pageTitle=document.title.replace(/\s*[|Â·-]\s*ChatGPT.*$/i,'').trim();
    return{id:conversationId,conversation_id:conversationId,title:pageTitle&&!/^chatgpt$|^dot$/i.test(pageTitle)?pageTitle:'Dot conversation',create_time:null,update_time:null,current_node:parent,mapping};
  }

  const waitForDom = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Resolve source links and AsyncImage assets from the rendered DIL components
  // when ChatGPT omits their bindings from the conversation API response.
  async function bindVisibleCitationUrls(conv) {
    if (!conv || !conv.mapping) return 0;
    const byId = new Map(Object.values(conv.mapping).filter((node) => node && node.message).map((node) => [node.message.id, node.message]));
    const previousFocus = document.activeElement;
    const visibleImages = new Map();
    let added = 0;
    // DIL wrappers differ between standard conversations and shared pages.
    // Keep a global image-source fallback for rendered OpenAI image results.
    for (const image of document.querySelectorAll('img[src*="images.openai.com"], img[src*="oaiusercontent.com"]')) {
      const url = image.currentSrc || image.src;
      if (/^https?:\/\//i.test(url) && CGX.isArchiveSafeUrl(url) && !visibleImages.has(url)) {
        visibleImages.set(url, {url,alt:(image.alt||'').trim()});
      }
    }
    for (const messageEl of document.querySelectorAll('[data-message-author-role="assistant"]')) {
      checkCancelled();
      const host = messageEl.closest('article') || messageEl.closest('[data-testid^="conversation-turn"]') || messageEl;
      for (const image of host.querySelectorAll('[data-d-component="image"] img[src]')) {
        const url = image.src;
        if (/^https?:\/\//i.test(url) && CGX.isArchiveSafeUrl(url) && !visibleImages.has(url)) {
          visibleImages.set(url, {url,alt:(image.alt||'').trim()});
        }
      }
      const id = host.getAttribute('data-message-id') || messageEl.getAttribute('data-message-id') || host.querySelector('[data-message-id]')?.getAttribute('data-message-id');
      const message = id && byId.get(id);
      if (!message) continue;
      const text = (message.content && Array.isArray(message.content.parts) ? message.content.parts : [])
        .filter((part) => typeof part === 'string').join('\n');
      const refsByPopover = [...text.matchAll(/<Cite\b[^>]*\brefs=\{(\[[\s\S]*?\])\}\s*\/?\s*>/g)]
        .map((match) => { try { return JSON.parse(match[1]).map(String); } catch (_) { return []; } });
      if (refsByPopover.length) {
        const triggers = [...host.querySelectorAll('[data-d-component="popover-trigger"][aria-haspopup="dialog"]')]
          .filter((trigger) => trigger.querySelector('[data-d-component="badge"]'));
        const bindings = {};
        for (let index = 0; index < Math.min(triggers.length, refsByPopover.length); index++) {
          checkCancelled();
          const trigger = triggers[index];
          const wasExpanded = trigger.getAttribute('aria-expanded') === 'true';
          if (!wasExpanded) { trigger.click(); await waitForDom(50); }
          const controlledId = trigger.getAttribute('aria-controls');
          const popover = (controlledId && document.getElementById(controlledId)) ||
            [...document.querySelectorAll('[role="dialog"]')].find((element) => element.querySelector('a[href]'));
          const links = popover ? [...popover.querySelectorAll('a[href]')].map((anchor) => {
            const url = anchor.href;
            if (!/^https?:\/\//i.test(url) || !CGX.isArchiveSafeUrl(url)) return null;
            const title = (anchor.innerText || anchor.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
            return { url, title, label: title || new URL(url).hostname.replace(/^www\./, '') };
          }).filter(Boolean) : [];
          if (!wasExpanded) trigger.click();
          if (!links.length) continue;
          for (const refId of refsByPopover[index]) {
            bindings[refId] = [...(bindings[refId] || []), ...links];
            added += links.length;
          }
        }
        if (Object.keys(bindings).length) {
          message.metadata = message.metadata || {};
          message.metadata.cgx_dom_citation_bindings = bindings;
        }
      }

      const queries = [...text.matchAll(/<AsyncImage\b([^>]*)\/?\s*>/gi)].map((match) => {
        return match[1].match(/\bquery\s*=\s*["']([^"']*)["']/i)?.[1] || '';
      });
      if (queries.length) {
        const images = [...host.querySelectorAll('[data-d-component="image"] img[src]')].map((image) => ({url:image.src,alt:(image.alt||'').trim()}))
          .filter((image) => /^https?:\/\//i.test(image.url) && CGX.isArchiveSafeUrl(image.url));
        if (images.length) {
          message.metadata = message.metadata || {};
          message.metadata.cgx_dom_async_images = queries.slice(0, images.length).map((query, index) => ({ ...images[index], query }));
          added += Math.min(queries.length, images.length);
        }
      }
    }
    // Shared pages can render the image components correctly while omitting
    // message IDs that match the conversation API. Recover those images by
    // matching their visible alt text against unresolved AsyncImage queries.
    const pendingImages = [];
    const assignedUrls = new Set();
    for (const node of Object.values(conv.mapping)) {
      const message = node && node.message;
      if (!message || message.author?.role !== 'assistant') continue;
      const text = (message.content?.parts || []).filter((part) => typeof part === 'string').join('\n');
      const queries = [...text.matchAll(/<AsyncImage\b([^>]*)\/?\s*>/gi)].map((match) =>
        match[1].match(/\bquery\s*=\s*["']([^"']*)["']/i)?.[1] || ''
      );
      const existing = message.metadata?.cgx_dom_async_images || [];
      for (const image of existing) if (image.url) assignedUrls.add(image.url);
      for (const query of queries) {
        if (!existing.some((image) => image.query === query && image.url)) pendingImages.push({message,query});
      }
    }
    const remainingImages = [...visibleImages.values()].filter((image) => !assignedUrls.has(image.url));
    const genericWords = new Set(['minimal','illustration','image','images','technology','advanced','blue','dark','complex','ai']);
    const words = (value) => String(value||'').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2 && !genericWords.has(word));
    for (const pending of pendingImages) {
      if (!remainingImages.length) break;
      const queryWords = new Set(words(pending.query));
      let bestIndex = 0, bestScore = -1;
      for (let i = 0; i < remainingImages.length; i++) {
        const score = words(remainingImages[i].alt).filter((word) => queryWords.has(word)).length;
        if (score > bestScore) { bestIndex = i; bestScore = score; }
      }
      const [image] = remainingImages.splice(bestIndex, 1);
      pending.message.metadata = pending.message.metadata || {};
      pending.message.metadata.cgx_dom_async_images = [
        ...(pending.message.metadata.cgx_dom_async_images || []),
        {...image,query:pending.query}
      ];
      added++;
    }
    if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
      try { previousFocus.focus({ preventScroll: true }); } catch (_) { /* best-effort */ }
    }
    return added;
  }

  async function exportCurrentJson() {
    const target=currentTarget();
    if(!target)throw new Error('Open a ChatGPT conversation before downloading JSON.');
    if(target.type==='dot')throw new Error('Raw conversation JSON is unavailable in a Dot view. Open a regular conversation to download its message tree.');
    const controller=jobAbortController;
    if(!controller)throw new Error('The JSON export job could not be started.');
    let timedOut=false,stage='the ChatGPT session';
    const timeout=setTimeout(()=>{timedOut=true;controller.abort();},90000);
    try {
      progressPercent(5,'Checking your ChatGPT session…');
      const session=await getSession(false,controller.signal);
      const accountId=(session.account&&session.account.id)||cookieAccountId()||null;
      const path=target.type==='share'
        ? `/backend-api/share/${encodeURIComponent(target.id)}`
        : `/backend-api/conversation/${encodeURIComponent(target.id)}`;
      stage='the conversation data';
      progressPercent(15,'Waiting for the raw conversation data…');
      const response=await authFetch(path,0,accountId,true,{signal:controller.signal});
      progressPercent(55,'Reading the conversation response…');
      const data=await response.json();
      if(controller.signal.aborted)throw controller.signal.reason||new DOMException('The operation was aborted.','AbortError');
      const conversation=data&&data.conversation||data;
      if(!conversation||!conversation.mapping||typeof conversation.mapping!=='object'||Array.isArray(conversation.mapping)) {
        throw new Error('ChatGPT did not return a conversation message tree.');
      }
      progressPercent(85,'Saving the raw conversation JSON…');
      const filename=`${CGX.safeName(conversation)}_${String(target.id).slice(0,12)}.json`;
      await download(filename,new Blob([JSON.stringify(conversation)],{type:'application/json;charset=utf-8'}));
      progressPercent(100,allDownloadsVerified?'Conversation JSON download confirmed by the browser.':'Conversation JSON prepared; check your browser downloads.');
      diag('export.raw-json.complete',{message_nodes:Object.keys(conversation.mapping).length,shared:target.type==='share'});
      return{count:1,failed:0,parts:1,jsonOnly:true,downloadVerified:allDownloadsVerified};
    } catch(error) {
      checkCancelled();
      if(timedOut)throw new Error(`Timed out waiting for ${stage} after 90 seconds.`);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function exportCurrent(opts){
    progressPercent(1,'Starting export…');
    const target=currentTarget(); if(!target){const e=new Error('No conversation or shared page is open.');diag('target.missing',{path:safeDiagnosticPath()});throw e;}
    diag('target.detected',targetDiagnosticSummary());
    let accountId=null; try { const session=await getSession(); accountId=(session.account&&session.account.id)||cookieAccountId()||null; } catch(e) { setCapability('session_api','unavailable',e.message); }
    progressPercent(4,'Session ready.');
    let r;
    try {
      if(target.type==='dot'){
        progressPercent(5,'Reading messages visible in this Dot…');
        let conv;
        try { conv=conversationFromDotDom(); }
        catch(e) {
          setCapability('dot_dom_export','unavailable',e.message);
          throw new Error('Could not read messages displayed in this Dot. Open the Dot conversation and wait for its messages to appear before exporting.');
        }
        const messageCount=Object.keys(conv.mapping||{}).length;
        setCapability('dot_dom_export','fallback','Exporting only messages rendered in the current Dot view.');
        diag('dot.dom-export',{messageCount});
        r=await exportConversation(conv.conversation_id,opts,'',{accountId,dot:true},conv,(p,label)=>progressPercent(5+p*0.9,label));
        r.dotDomExport=true;
      } else if(target.type==='share'){
        const data=await apiGet(`/backend-api/share/${encodeURIComponent(target.id)}`,accountId);
        setCapability('share_current','available');
        const conv=data.conversation||data;
        const cid=conv.conversation_id||conv.id||target.id;
        try {
          const componentCount=await bindVisibleCitationUrls(conv);
          if(componentCount)diag('rich-content.dom-resolved',{items:componentCount});
        } catch(e) { checkCancelled(); diag('citations.dom-resolution-failed',{error:e}); }
        r=await exportConversation(cid,opts,'',{accountId,shared:true,shareId:target.id},conv,(p,label)=>progressPercent(5+p*0.9,label));
        setCapability('conversation_api','available');
      } else {
        const conv=await apiGet(`/backend-api/conversation/${encodeURIComponent(target.id)}`,accountId);
        try {
          const componentCount=await bindVisibleCitationUrls(conv);
          if(componentCount)diag('rich-content.dom-resolved',{items:componentCount});
        } catch(e) { checkCancelled(); diag('citations.dom-resolution-failed',{error:e}); }
        r=await exportConversation(target.id,opts,'',{accountId},conv,(p,label)=>progressPercent(5+p*0.9,label));
        setCapability('conversation_api','available');
      }
    } catch (e) {
      checkCancelled();
      if(e&&e.downloadFailure)throw e;
      if(target.type==='dot'){
        diag('dot.dom-export.failed',{error:e});
        setCapability('dot_dom_export','unavailable',e.message);
        throw e;
      }
      diag('conversation-api.fallback',{error:e});
      setCapability('conversation_api','unavailable',e.message);
      const conv=conversationFromDom(target.id);
      r=await exportConversation(conv.conversation_id,opts,'',{accountId,shared:target.type==='share',shareId:target.type==='share'?target.id:null},conv,(p,label)=>progressPercent(5+p*0.9,label));
    }
    if(r.imageFailures||r.fileFailures){
      diag('export.partial',{imageFailures:r.imageFailures,fileFailures:r.fileFailures});
      r.files.push({name:'_diagnostic.log',content:diagnosticLog({result:{image_failures:r.imageFailures,file_failures:r.fileFailures}})});
    }
    const embeddedOnly = opts.embeddedMd && !opts.modernEmbeddedMd && opts.md && !opts.html && !opts.images && !opts.files && !opts.json && !opts.branches && !opts.incremental;
    if (embeddedOnly) {
      const embedded = r.files.find(f => /(?:\.embedded\.md|\.modern\.joplin\.md)$/i.test(f.name));
      if (!embedded) throw new Error('Self-contained Markdown could not be generated.');
      const suffix = opts.modernEmbeddedMd ? '.modern.joplin.md' : '.embedded.md';
      progressPercent(98,'Preparing download…');
      await download(`${r.base}${suffix}`, new Blob([embedded.content], {type:'text/markdown;charset=utf-8'}));
      progressPercent(100,allDownloadsVerified?'Browser confirmed the export download.':'Export file prepared; check your browser downloads.');
      return{count:1,failed:0,imageFailures:r.imageFailures,fileFailures:r.fileFailures,parts:1,embeddedOnly:true,dotDomExport:!!r.dotDomExport,downloadVerified:allDownloadsVerified};
    }
    const markdownOnly = opts.md && !opts.html && !opts.embeddedMd && !opts.images && !opts.files && !opts.json && !opts.branches && !opts.incremental;
    if (markdownOnly) {
      const markdown = r.files.find(f => f.name === `${r.base}.md`);
      if (!markdown) throw new Error('Markdown could not be generated.');
      progressPercent(98,'Preparing download…');
      await download(`${r.base}.md`, new Blob([markdown.content], {type:'text/markdown;charset=utf-8'}));
      progressPercent(100,allDownloadsVerified?'Browser confirmed the export download.':'Export file prepared; check your browser downloads.');
      return{count:1,failed:0,imageFailures:r.imageFailures,fileFailures:r.fileFailures,parts:1,markdownOnly:true,dotDomExport:!!r.dotDomExport,downloadVerified:allDownloadsVerified};
    }
    if (opts.modernEmbeddedMd) {
      progressPercent(97,'Building JEX archive…');
      checkCancelled();
      const archive=buildJex(r.conv, r.files);
      progressPercent(99,'Waiting for the browser to confirm the JEX download…');
      await download(`${r.base}.jex`,archive);
      progressPercent(100,allDownloadsVerified?'Browser confirmed the export download.':'Export file prepared; check your browser downloads.');
      return{count:1,failed:0,imageFailures:r.imageFailures,fileFailures:r.fileFailures,parts:1,joplin:true,dotDomExport:!!r.dotDomExport,downloadVerified:allDownloadsVerified};
    }
    progressPercent(96,'Building manifest…');
    r.files.push({name:'_capabilities.json',content:JSON.stringify(capabilitySnapshot(),null,2)});
    await addManifest(r.files,{schema_version:4,exported_at:new Date().toISOString(),conversation_count:1,embedded_markdown:!!opts.embeddedMd,capabilities:capabilitySnapshot()},opts.checksums,(done,total)=>progressPercent(96+2*done/Math.max(total,1),`Building manifest (${done}/${total})…`));
    progressPercent(99,'Building ZIP archive…');
    checkCancelled();
    await download(`${r.base}.zip`,CGX_buildZip(r.files));
    progressPercent(100,allDownloadsVerified?'Browser confirmed the export download.':'Export file prepared; check your browser downloads.');
    return{count:1,failed:0,imageFailures:r.imageFailures,fileFailures:r.fileFailures,parts:1,dotDomExport:!!r.dotDomExport,downloadVerified:allDownloadsVerified};
  }

  async function pagedOffset(pathBuilder, accountId,onPage=()=>{},maxItems=Infinity){
    const out=[];let offset=0,total=Infinity;
    while(offset<total&&out.length<maxItems){checkCancelled();const page=await apiGet(pathBuilder(offset),accountId);checkCancelled();const batch=page.items||page.conversations||[];if(!batch.length)break;out.push(...batch.slice(0,Math.max(0,maxItems-out.length)));total=typeof page.total==='number'?page.total:Infinity;offset+=batch.length;onPage(out.length,batch.length,total,batch);if(out.length>=maxItems||batch.length<PAGE_SIZE&&total===Infinity)break;await jobSleep(DELAY_MS);}return out;
  }

  async function listProjects(accountId){
    const projects=[]; const seen=new Set(); let cursor=null; let first=true;
    const variants=(cur)=>{
      const qs=[];
      const a=new URLSearchParams({owned_only:'true',conversations_per_gizmo:'0'}); if(cur)a.set('cursor',cur); qs.push(`/backend-api/gizmos/snorlax/sidebar?${a}`);
      const b=new URLSearchParams({conversations_per_gizmo:'0'}); if(cur)b.set('cursor',cur); qs.push(`/backend-api/gizmos/snorlax/sidebar?${b}`);
      const c=new URLSearchParams(); if(cur)c.set('cursor',cur); qs.push(`/backend-api/gizmos/snorlax/sidebar${String(c)?`?${c}`:''}`);
      return qs;
    };
    do {
      checkCancelled();
      let data=null;
      for (const path of variants(first?null:cursor)) { const r=await tryApiGet(path,accountId,'projects_list'); if(r.ok){data=r.data;break;} }
      if(!data) break; first=false;
      for(const it of data.items||data.gizmos||data.projects||[]){const g=(it&&it.gizmo&&it.gizmo.gizmo)||(it&&it.gizmo)||it;if(!g)continue;const id=g.id||g.gizmo_id||g.project_id;if(id&&!seen.has(id)){seen.add(id);projects.push({...g,_cgxSidebarItem:it});}}
      cursor=data.cursor||data.next_cursor||null; if(cursor)await jobSleep(DELAY_MS);
    } while(cursor);
    // Projects visible in the sidebar can be omitted from its API. Merge their
    // rendered IDs so their conversations reach the normal project scan,
    // export, and per-conversation deletion flows. Pinned projects live in a
    // separate sidebar section and are handled independently below.
    try{
      const addVisibleProject=(id,row,pinned=false)=>{
        if(!id||seen.has(id))return;
        const name=((row&&row.getAttribute('data-app-action-sidebar-project-label'))||
          (row&&row.getAttribute('data-sidebar-project-label'))||
          (row&&row.getAttribute('data-sidebar-project-name'))||
          (row&&row.innerText)||'').trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean)[0]||'Project';
        seen.add(id);projects.push({id,name,_cgxPinnedProject:pinned,_cgxSidebarItem:{}});
      };
      // ChatGPT's current project nodes expose kind + container-id, but not a
      // data-sidebar-project-container attribute (pinned or otherwise).
      for(const container of document.querySelectorAll('[data-sidebar-project-kind="local"]')){
        const row=container.querySelector('[data-app-action-sidebar-project-row][data-app-action-sidebar-project-id]')||container.querySelector('[data-sidebar-project-row][data-sidebar-project-id]')||container.querySelector('[data-app-action-sidebar-project-id], [data-sidebar-project-id]');
        const id=row&&(row.getAttribute('data-app-action-sidebar-project-id')||row.getAttribute('data-sidebar-project-id'));
        addVisibleProject(id,row,!!container.closest('[data-sidebar-project-container-id="pinned"]'));
      }
      // The pinned section has its own container (data-sidebar-project-container-id="pinned")
      // and may render project rows without the "local" kind marker used above.
      for(const section of document.querySelectorAll('[data-sidebar-project-container-id="pinned"]')){
        for(const row of section.querySelectorAll('[data-app-action-sidebar-project-id], [data-sidebar-project-id]')){
          addVisibleProject(row.getAttribute('data-app-action-sidebar-project-id')||row.getAttribute('data-sidebar-project-id'),row,true);
        }
        for(const container of section.querySelectorAll('[data-sidebar-project-container-id^="project:"]')){
          const id=container.getAttribute('data-sidebar-project-container-id').slice('project:'.length);
          const row=container.querySelector('[data-sidebar-project-row]')||container;
          addVisibleProject(id,row,true);
        }
        // Fallback for pinned project links if the row data attributes change.
        for(const link of section.querySelectorAll('a[href*="/g/g-p-"]')){
          const match=(link.getAttribute('href')||'').match(/\/g\/(g-p-[^/?#]+)/);
          if(match)addVisibleProject(match[1],link,true);
        }
      }
    }catch(_){}
    if(!projects.length && !capabilityState.projects_list) setCapability('projects_list','unavailable','No Projects endpoint available or no Project exists in this workspace.');
    return projects;
  }

  async function listProjectConversations(project,accountId,onCount=()=>{}){
    const projectId=typeof project==='string'?project:(project.id||project.gizmo_id||project.project_id);
    const sidebarItem=project&&typeof project==='object'?project._cgxSidebarItem:null;
    const rawPreview=(sidebarItem&&(sidebarItem.conversations||sidebarItem.items||sidebarItem.preview))||(project&&typeof project==='object'&&project.conversations)||[];
    const preview=Array.isArray(rawPreview)?rawPreview:Array.isArray(rawPreview?.items)?rawPreview.items:Array.isArray(rawPreview?.conversations)?rawPreview.conversations:(rawPreview&&typeof rawPreview==='object'&&(rawPreview.id||rawPreview.conversation_id)?[rawPreview]:[]);
    const out=[...preview]; let cursor='0'; let fetched=false;if(out.length)onCount(out.length,out);
    while(cursor!=null){
      checkCancelled();
      const r=await tryApiGet(`/backend-api/gizmos/${encodeURIComponent(projectId)}/conversations?cursor=${encodeURIComponent(cursor)}`,accountId,'project_conversations');
      if(!r.ok) break; fetched=true; const data=r.data; const batch=data.items||data.conversations||[];out.push(...batch);if(batch.length)onCount(out.length,batch); cursor=data.cursor||data.next_cursor||null;if(cursor)await jobSleep(DELAY_MS);
    }
    // A project visible in the Pinned sidebar can show its conversation links
    // even when the project conversations endpoint omits them. The URL carries
    // both IDs: /g/{projectId}/c/{conversationId}. Supplement, never replace,
    // the richer API records with these lightweight sidebar entries.
    try{
      const known=new Set(out.map(x=>x&&(x.conversation_id||x.id)).filter(Boolean));
      for(const link of document.querySelectorAll('a[href*="/g/"]')){
        const href=link.getAttribute('href')||'';
        const match=href.match(/^\/g\/([^/?#]+)\/c\/([^/?#]+)/);
        if(!match||decodeURIComponent(match[1])!==String(projectId))continue;
        const id=decodeURIComponent(match[2]);if(!id||known.has(id))continue;
        known.add(id);
        out.push({id,conversation_id:id,title:(link.getAttribute('aria-label')||link.innerText||'Project conversation').trim()});
      }
    }catch(_){}
    const seen=new Map(); for(const x of out){const id=x&& (x.conversation_id||x.id);if(id)seen.set(id,x);}
    if(!fetched && preview.length) setCapability('project_conversations','fallback','Using previews available in the Projects sidebar.');
    const conversations=[...seen.values()];
    conversations._cgxComplete=fetched&&cursor==null;
    return conversations;
  }

  async function listShared(accountId,onCount=()=>{}){
    try{const xs=await pagedOffset(o=>`/backend-api/shared_conversations?offset=${o}&limit=${PAGE_SIZE}&order=created`,accountId,(n,_size,_total,batch)=>onCount(n,batch));setCapability('shared_list','available');return xs;}
    catch(e){
      checkCancelled();
      const r=await tryApiGet('/backend-api/shared_conversations?order=created',accountId,'shared_list');
      if(r.ok){const xs=r.data.items||r.data.conversations||[];if(xs.length)onCount(xs.length,xs);return xs;}
      return[];
    }
  }

  async function listRegular(accountId, archived=false,onCount=()=>{},maxItems=Infinity){
    try {
      const xs=await pagedOffset(o=>`/backend-api/conversations?offset=${o}&limit=${PAGE_SIZE}&order=updated&is_archived=${archived}`,accountId,(n,_size,_total,batch)=>onCount(n,batch),maxItems);
      setCapability(archived?'archived_list':'conversation_list','available'); return xs;
    } catch(e) {
      checkCancelled();
      if(!archived){
        try { const xs=await pagedOffset(o=>`/backend-api/conversations?offset=${o}&limit=${PAGE_SIZE}&order=updated`,accountId,(n,_size,_total,batch)=>onCount(n,batch),maxItems); setCapability('conversation_list','fallback','Endpoint sans is_archived.'); return xs; } catch(e2){ checkCancelled();setCapability('conversation_list','unavailable',e2.message); }
      } else setCapability('archived_list','unavailable',e.message);
      return [];
    }
  }

  // The pinned-items sidebar is a separate ChatGPT surface: standalone pinned
  // chats can be absent from /backend-api/conversations. Keep these distinct
  // from project conversations (a pinned project is still scanned as a project).
  function listPinnedConversations(accountId){
    const out=[],seen=new Set();
    try{
      for(const row of document.querySelectorAll('[data-pinned-content-tab-drop-key^="chatgpt:conversation:"]')){
        const key=row.getAttribute('data-pinned-content-tab-drop-key')||'';
        const id=key.slice('chatgpt:conversation:'.length).trim();
        if(!id||seen.has(id))continue;
        seen.add(id);
        const label=row.querySelector('[data-sidebar-item-label], [data-sidebar-item-title]');
        const title=((label&&label.textContent)||row.innerText||'').split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!/^dés?épingler|^unpin|^remove from pins/i.test(s))[0]||'Pinned conversation';
        out.push({conversation_id:id,title,_cgxPinned:true,_cgxArchived:false,_cgxAccountId:accountId});
      }
    }catch(_){}
    return out;
  }

  // Project conversation links are independently available in the rendered
  // sidebar. Collect them as a last-mile fallback even if project enumeration
  // or the per-project API endpoint fails to return the pinned project.
  function listVisibleProjectConversations(accountId){
    const out=[],seen=new Set();
    try{
      for(const link of document.querySelectorAll('a[href*="/g/"][href*="/c/"]')){
        const href=link.getAttribute('href')||'';
        const match=href.match(/^\/g\/([^/?#]+)\/c\/([^/?#]+)/);
        if(!match)continue;
        const projectId=decodeURIComponent(match[1]),id=decodeURIComponent(match[2]);
        if(!projectId.startsWith('g-p-')||!id||seen.has(id))continue;
        seen.add(id);
        const container=link.closest('[data-sidebar-project-kind="local"]');
        const projectRow=container&&container.querySelector('[data-app-action-sidebar-project-id]');
        const projectTitle=projectRow&&(projectRow.getAttribute('data-app-action-sidebar-project-label')||projectRow.innerText);
        const title=(link.getAttribute('aria-label')||link.innerText||'Project conversation').trim();
        out.push({id,conversation_id:id,title,_cgxProjectId:projectId,_cgxProjectTitle:(projectTitle||'').trim()||'Project',_cgxAccountId:accountId});
      }
    }catch(_){}
    return out;
  }

  function timeMs(v){if(v==null)return 0;if(typeof v==='number')return v>1e12?v:v*1000;const t=Date.parse(v);return Number.isFinite(t)?t:0;}

  // Conversation ids are global, so one conversation can only appear once.
  // The same workspace can be reachable under two account ids (the personal
  // space is both its real id and the "_account=personal" cookie value);
  // keying by account would export every conversation twice.
  function mergeListed(found){
    const byId=new Map();
    for(const x of found){
      const id=x.conversation_id||x.id;if(!id)continue;
      const prev=byId.get(id);
      byId.set(id,prev?{...x,...prev,_cgxShared:!!(prev._cgxShared||x._cgxShared),_cgxShareId:prev._cgxShareId||x._cgxShareId,_cgxProjectId:prev._cgxProjectId||x._cgxProjectId,_cgxProjectTitle:prev._cgxProjectTitle||x._cgxProjectTitle,_cgxArchived:!!(prev._cgxArchived||x._cgxArchived),_cgxPinned:!!(prev._cgxPinned||x._cgxPinned)}:x);
    }
    return[...byId.values()];
  }
  // An account whose active conversations are exactly those of an account
  // already scanned is an alias of that workspace: skip its other scans.
  function isAccountAlias(scannedSets,list){
    const ids=new Set(list.map(x=>x.conversation_id||x.id).filter(Boolean));
    if(!ids.size)return false;
    const alias=scannedSets.some(prev=>prev.size===ids.size&&[...ids].every(id=>prev.has(id)));
    if(!alias)scannedSets.push(ids);
    return alias;
  }

  async function listAll(opts,onProgress=()=>{},onItems=()=>{}){
    const startedAt=Date.now(); let stage='Connecting to the account…';
    const found=[]; const projectsIndex=[]; const projectDeletionCandidates=[];let observed=0;
    const elapsed=()=>{const s=Math.floor((Date.now()-startedAt)/1000);return s>=60?`${Math.floor(s/60)}m ${s%60}s`:`${s}s`;};
    const announce=count=>{if(count!=null)observed=Math.max(observed,count);else observed=Math.max(observed,found.length);onProgress(`${stage} · ${observed} found · ${elapsed()} elapsed`);};
    const heartbeat=setInterval(announce,5000);
    try{
      announce();
      const session=await getSession(); const accounts=collectAccountIds(session);
      const scannedSets=[],aliases=new Set();
      const realAccounts=()=>accounts.filter(id=>!aliases.has(id));
      const limit=Math.max(0,Math.floor(Number(opts.conversationLimit)||0));
      if(limit){
        for(let accountNo=0;accountNo<accounts.length;accountNo++){
          checkCancelled();
          const accountId=accounts[accountNo],accountLabel=accounts.length>1?`workspace ${accountNo+1}/${accounts.length}: `:'';
          stage=`${accountLabel}scanning recent active conversations (up to ${limit})`;announce();
          const active=await listRegular(accountId,false,(count,batch)=>{announce(found.length+count);if(batch)onItems(batch.map(x=>({...x,_cgxArchived:false,_cgxAccountId:accountId})));},limit);
          if(isAccountAlias(scannedSets,active)){aliases.add(accountId);setCapability('workspace_alias','detected',`Account ${accountNo+1} is an alias of an already scanned workspace.`);continue;}
          for(const x of active)found.push({...x,_cgxArchived:false,_cgxAccountId:accountId});
        }
        const items=mergeListed(found).sort((a,b)=>timeMs(b.update_time||b.create_time)-timeMs(a.update_time||a.create_time)).slice(0,limit);
        onProgress(`${items.length} most recent active conversations found · ${elapsed()} elapsed`);
        return{items,projectsIndex,projectDeletionCandidates,accounts:realAccounts()};
      }
      for(let accountNo=0;accountNo<accounts.length;accountNo++){
        checkCancelled();
        const accountId=accounts[accountNo], accountLabel=accounts.length>1?`workspace ${accountNo+1}/${accounts.length}: `:'';
        stage=`${accountLabel}scanning active conversations`;announce();
        const active=await listRegular(accountId,false,(count,batch)=>{announce(found.length+count);if(batch)onItems(batch.map(x=>({...x,_cgxArchived:false,_cgxAccountId:accountId})));});
        const pinned=listPinnedConversations(accountId);
        if(pinned.length){found.push(...pinned);onItems(pinned);announce();}
        if(isAccountAlias(scannedSets,active)){aliases.add(accountId);setCapability('workspace_alias','detected',`Account ${accountNo+1} is an alias of an already scanned workspace; skipped.`);continue;}
        for(const x of active)found.push({...x,_cgxArchived:false,_cgxAccountId:accountId});announce();
        stage=`${accountLabel}scanning archived conversations`;announce();
        const archived=await listRegular(accountId,true,(count,batch)=>{announce(found.length+count);if(batch)onItems(batch.map(x=>({...x,_cgxArchived:true,_cgxAccountId:accountId})));}); for(const x of archived)found.push({...x,_cgxArchived:true,_cgxAccountId:accountId});announce();
        const visibleProjectConversations=listVisibleProjectConversations(accountId);
        if(visibleProjectConversations.length){found.push(...visibleProjectConversations);onItems(visibleProjectConversations);announce();}
        stage=`${accountLabel}finding projects`;announce();
        try{
          const projects=await listProjects(accountId);
          for(let projectNo=0;projectNo<projects.length;projectNo++){
            const p=projects[projectNo],pid=p.id||p.gizmo_id||p.project_id;if(!pid)continue;
            const pname=(p.display&&p.display.name)||p.name||p.title||'Project';
            stage=`${accountLabel}scanning project ${projectNo+1}/${projects.length}`;announce();
            let xs=[];try{xs=await listProjectConversations(p,accountId,(count,batch)=>{announce(found.length+count);if(batch)onItems(batch.map(x=>({...x,_cgxProjectId:pid,_cgxProjectTitle:pname,_cgxAccountId:accountId})));});}catch(e){checkCancelled();setCapability('project_conversations','unavailable',e.message);}
            projectsIndex.push({id:pid,name:pname,workspace_id:accountId,conversation_count:xs.length});
            projectDeletionCandidates.push({id:pid,name:pname,workspace_id:accountId,conversation_ids:xs.map(x=>x.conversation_id||x.id).filter(Boolean),conversations_complete:!!xs._cgxComplete});
            for(const x of xs)found.push({...x,_cgxProjectId:pid,_cgxProjectTitle:pname,_cgxAccountId:accountId});
          }
        }catch(e){checkCancelled();}
        stage=`${accountLabel}scanning shared conversations`;announce();
        for(const sh of await listShared(accountId,(count,batch)=>{announce(found.length+count);if(batch)onItems(batch.map(x=>({...x,_cgxShared:true,_cgxShareId:x.share_id||x.id,_cgxAccountId:accountId})));})) found.push({...sh,_cgxShared:true,_cgxShareId:sh.share_id||sh.id,_cgxAccountId:accountId});announce();
      }
      stage='Removing duplicates and preparing the export';announce();
      checkCancelled();
      let items=mergeListed(found);
      if(opts.since){const since=Number(opts.since)||0;items=items.filter(x=>timeMs(x.update_time||x.create_time)>since);}
      onProgress(`${items.length} unique conversations found · ${elapsed()} elapsed`);
      return{items,projectsIndex,projectDeletionCandidates,accounts:realAccounts()};
    }finally{clearInterval(heartbeat);}
  }

  async function exportAllJex(opts, listed){
    const entries=[]; let errors=[], failureDetails=[], failedIds=[], exported=0, failed=0;
    let imageFailures=0, fileFailures=0;
    const notebookId=jexId();
    const limit=Math.max(0,Math.floor(Number(opts.conversationLimit)||0));
    const items=limit?listed.items.slice(0,limit):listed.items;
    const concurrency=1;
    let nextIndex=0,completed=0;
    const active=new Set();
    const stamp=exportFileStamp();
    const startedAt=Date.now();
    const durationLabel=seconds=>{
      const value=Math.max(0,Math.ceil(seconds));
      const hours=Math.floor(value/3600), minutes=Math.floor((value%3600)/60), rest=value%60;
      if(hours)return `${hours}h ${minutes}m`;
      if(minutes)return `${minutes}m ${rest}s`;
      return `${rest}s`;
    };
    const report=(detail)=>{
      const total=items.length;
      const elapsed=(Date.now()-startedAt)/1000;
      const average=completed>0?elapsed/completed:0;
      const remaining=completed>0?average*(total-completed):null;
      const eta=remaining==null?'estimating time left…':`~${durationLabel(remaining)} left`;
      const inProgress=active.size?`processing ${[...active].join(', ')} (${active.size} active)`:'waiting for workers';
      const label=`${completed}/${total} conversations · ${exported} exported · ${failed} failed · elapsed ${durationLabel(elapsed)} · ${eta} · ${detail||inProgress}`;
      progressPercent(total?Math.round(7+90*completed/total):97,label,completed,total);
    };
    const worker=async()=>{
      while(true){
        checkCancelled();
        const i=nextIndex++;
        if(i>=items.length)return;
        const item=items[i], id=item.conversation_id||item.id, accountId=item._cgxAccountId||null;
        active.add(String(i+1));report();
        try{
          let convOverride=null;
          if(item._cgxShared && !item.mapping && item._cgxShareId){
            try{const sd=await apiGet(`/backend-api/share/${encodeURIComponent(item._cgxShareId)}`,accountId);convOverride=sd.conversation||sd;}catch(e){checkCancelled();}
          }
          // Joplin's Markdown parser handles tables more reliably than the
          // styled HTML question cards used by standalone Markdown exports.
          const jexOpts={...opts,md:true,mdHtml:false,jexRichHtml:false,jexCompactHtml:true,html:false,images:true,files:true,json:false,embeddedMd:true,modernEmbeddedMd:true,branches:false};
          const r=await exportConversation(id,jexOpts,'',{projectId:item._cgxProjectId,projectTitle:item._cgxProjectTitle,archived:item._cgxArchived,shared:item._cgxShared,shareId:item._cgxShareId,accountId},convOverride);
          checkCancelled();entries.push(...buildJexEntries(r.conv,r.files,notebookId));
          imageFailures+=r.imageFailures;
          fileFailures+=r.fileFailures;
          if(r.imageFailures||r.fileFailures) failedIds.push({id,accountId,partial:true});
          exported++;
        }catch(e){
          checkCancelled();
          const detail={conversation_index:i+1,conversation_title:redactDiagnosticText(item.title||'Untitled').slice(0,200),error_type:e.name||'Error',http_status:e.status||null,message:redactDiagnosticText(e.message||e),stack:e.stack?redactDiagnosticText(e.stack):null};
          errors.push(`Conversation ${i+1} (${item.title||'untitled'}) : ${detail.http_status?`HTTP ${detail.http_status}: `:''}${detail.message}`);
          failureDetails.push(detail);failedIds.push({id,accountId});liveFailureDetails=failureDetails;failed++;diag('conversation.error',{index:i+1,error:e});
        }
        active.delete(String(i+1));completed++;report(`conversation ${i+1} processed`);
        if(nextIndex<items.length){const delay=Math.max(0,Math.min(30000,Number(opts.jexDelayMs??DEFAULT_JEX_CONVERSATION_DELAY_MS)||0));await jobSleep(delay);}
      }
    };
    await Promise.all(Array.from({length:Math.min(concurrency,listed.items.length)},()=>worker()));
    checkCancelled();if(!exported) throw new Error(errors.length?'No conversations could be exported as JEX.':'No conversations found.');
    entries.unshift(jexNotebookEntry(notebookId,'ChatGPT conversations',exported));
    progressPercent(98,`Building one JEX notebook with ${exported} conversation notes…`,items.length,items.length);
    checkCancelled();await download(`chatgpt-joplin-export_${stamp}.jex`,CGX_buildTar(entries));
    if(errors.length){
      await download(`chatgpt-joplin-export_${stamp}_errors.txt`,new Blob([errors.join('\n')+'\n'],{type:'text/plain;charset=utf-8'}));
      await download(`chatgpt-joplin-export_${stamp}_errors.log`,new Blob([diagnosticLog({result:{conversation_failures:failureDetails}})],{type:'application/json;charset=utf-8'}));
    }
    progressPercent(100,`${items.length}/${items.length} conversations · ${exported} exported · ${failed} failed · one JEX notebook ready`,items.length,items.length);
    return{count:exported,failed,failedIds,imageFailures,fileFailures,parts:1,joplinHistory:true,failureDetails,exportedItems:succeededItems(items,failedIds),projectDeletionCandidates:listed.projectDeletionCandidates||[],downloadVerified:allDownloadsVerified};
  }

  async function storageGet(key){try{const r=await api.storage.local.get(key);return r[key];}catch(_){return null;}}
  async function storageSet(obj){try{await api.storage.local.set(obj);}catch(_){} }

  async function finalizePart(files,index,meta,opts,partNo){
    checkCancelled();
    if(opts.html&&index.length)files.push({name:'index.html',content:CGX.indexHtml(index)});
    if(meta.projectsIndex&&meta.projectsIndex.length)files.push({name:'projects/project-index.json',content:JSON.stringify(meta.projectsIndex,null,2)});
    if(meta.errors&&meta.errors.length)files.push({name:'_erreurs.txt',content:meta.errors.join('\n')+'\n'});
    if((meta.errors&&meta.errors.length)||meta.imageFailures||meta.fileFailures)files.push({name:'_diagnostic.log',content:diagnosticLog({result:{conversation_failures:(meta.errors||[]).length,image_failures:meta.imageFailures||0,file_failures:meta.fileFailures||0,part:partNo}})});
    files.push({name:'_capabilities.json',content:JSON.stringify(capabilitySnapshot(),null,2)});
    await addManifest(files,{schema_version:4,exported_at:new Date().toISOString(),embedded_markdown:!!opts.embeddedMd,conversation_count:index.length,failures:(meta.errors||[]).length,image_failures:meta.imageFailures||0,file_failures:meta.fileFailures||0,workspace_ids:meta.accounts||[],part:partNo,incremental_since:meta.since||null,capabilities:capabilitySnapshot()},opts.checksums);
    const stamp=exportFileStamp();const suffix=partNo>1?`_part-${String(partNo).padStart(3,'0')}`:'';
    checkCancelled();
    checkCancelled();await download(`chatgpt-export_${stamp}${suffix}.zip`,CGX_buildZip(files));
  }

  async function exportAll(opts, preparedList=null){
    progressPercent(1,'Searching account history…');
    const previousIndex=opts.incremental?((await storageGet('cgx-export-index'))||{}):{};
    const listed=preparedList||await listAll({...opts,since:null},label=>progressPercent(1,label));
    progressPercent(7,`Found ${listed.items.length} conversation${listed.items.length===1?'':'s'}.`);
    if(opts.format==='jex') return exportAllJex(opts,listed);
    const nextIndex={...previousIndex}; const items=[];
    for (const item of listed.items) {
      checkCancelled();
      const id=item.conversation_id||item.id; const key=`${item._cgxAccountId||'personal'}:${id}`;
      const fingerprint=await sha256Hex(JSON.stringify([item.update_time||item.create_time||null,item.title||'',!!item._cgxArchived,item._cgxProjectId||null,item._cgxShareId||null]));
      item._cgxFingerprint=fingerprint; item._cgxIndexKey=key;
      if (!opts.incremental || !previousIndex[key] || previousIndex[key].fingerprint!==fingerprint) items.push(item);
    }
    const limit=Math.max(0,Math.floor(Number(opts.conversationLimit)||0));
    if(limit)items.splice(limit);
    if(!items.length)throw new Error(opts.incremental?'No new or modified conversations since the last export.':'No conversations found.');
    let files=[],index=[],used=new Set(),errors=[],failedIds=[];let imageFailures=0,fileFailures=0,totalErrors=0,totalImageFailures=0,totalFileFailures=0,part=1,parts=0,bytes=0;
    const maxBytes=Math.max(100,Number(opts.partSizeMB)||1024)*1024*1024;
    const flush=async(force=false)=>{if(!files.length&&!force)return;checkCancelled();totalErrors+=errors.length;totalImageFailures+=imageFailures;totalFileFailures+=fileFailures;await finalizePart(files,index,{projectsIndex:listed.projectsIndex,errors,imageFailures,fileFailures,accounts:listed.accounts,since:opts.since},opts,part);parts++;part++;files=[];index=[];errors=[];imageFailures=0;fileFailures=0;bytes=0;await jobSleep(500);};
    for(let i=0;i<items.length;i++){
      checkCancelled();
      const item=items[i],id=item.conversation_id||item.id,accountId=item._cgxAccountId||null;
      const overall=(sub,label='')=>{
        // Keep the displayed percentage aligned with the conversation count:
        // 271/271 must reach 100%, rather than stopping at the old 92% cap.
        // The finalization steps below stay at 100% so the indicator never
        // jumps backwards after the last conversation has been read.
        const progress=i+Math.max(0,Math.min(100,sub))/100;
        const percent=Math.min(100,Math.round(100*progress/items.length));
        progressPercent(percent,`Conversation ${i+1}/${items.length}${label?`: ${label}`:''}`,i,items.length);
      };
      overall(0,'Starting…');
      try{
        let root=item._cgxProjectId?`projects/${cleanFilename(item._cgxProjectTitle,'Project')}/`:(item._cgxArchived?'archived/':(item._cgxShared?'shared/':'conversations/'));
        if(listed.accounts.filter(Boolean).length>1)root=`workspaces/${cleanFilename(accountId||'personal')}/${root}`;
        let folder=CGX.safeName(item);const key=`${root}${folder}`;if(used.has(key))folder+=`_${String(id).slice(0,8)}`;used.add(`${root}${folder}`);const prefix=`${root}${folder}/`;
        let convOverride=null;
        if(item._cgxShared && !item.mapping && item._cgxShareId){try{const sd=await apiGet(`/backend-api/share/${encodeURIComponent(item._cgxShareId)}`,accountId);convOverride=sd.conversation||sd;}catch(e){checkCancelled();} }
        const r=await exportConversation(id,opts,prefix,{projectId:item._cgxProjectId,projectTitle:item._cgxProjectTitle,archived:item._cgxArchived,shared:item._cgxShared,shareId:item._cgxShareId,accountId},convOverride,(p,label)=>overall(p,label));
        const rBytes=r.files.reduce((n,f)=>n+sizeOf(f),0);
        if(files.length&&bytes+rBytes>maxBytes)await flush();
        files.push(...r.files);bytes+=rBytes;imageFailures+=r.imageFailures;fileFailures+=r.fileFailures;
        index.push({title:r.conv.title||'Untitled',href:`${prefix}${r.mainName}.${opts.html?'html':'md'}`,date:CGX.formatDate(r.conv.update_time),project:item._cgxProjectTitle||'',archived:!!item._cgxArchived,shared:!!item._cgxShared,messages:r.turns.length,size:formatBytes(rBytes),search:plainSearch(r.turns)});
        // Retain a readable partial archive, but retry this conversation next
        // time and exclude it from every post-export deletion flow.
        if(r.imageFailures||r.fileFailures){
          failedIds.push({id,accountId,partial:true});
          delete nextIndex[item._cgxIndexKey];
        } else nextIndex[item._cgxIndexKey]={fingerprint:item._cgxFingerprint,updated_at:item.update_time||item.create_time||null,exported_at:new Date().toISOString()};
      }catch(e){checkCancelled();if(e.downloadFailure)throw e;diag('conversation.error',{index:i+1,error:e});errors.push(`${item.title||id} : ${e.message}`);failedIds.push({id,accountId});}
      overall(100,'Done.');
      await jobSleep(DELAY_MS);
    }
    checkCancelled();
    progressPercent(100,'Finalizing archive…',items.length,items.length);await flush(true);
    progressPercent(100,'Saving export state…',items.length,items.length);
    if(allDownloadsVerified){
      const state={'cgx-export-index':nextIndex};
      if(!totalErrors&&!totalImageFailures&&!totalFileFailures)state['cgx-last-full-export']=Date.now();
      await storageSet(state);
    }
    progressPercent(100,'Export ready.',items.length,items.length);
    return{count:items.length-totalErrors,failed:totalErrors,failedIds,imageFailures:totalImageFailures,fileFailures:totalFileFailures,parts,exportedItems:succeededItems(items,failedIds),projectDeletionCandidates:listed.projectDeletionCandidates||[],downloadVerified:allDownloadsVerified};
  }
  function succeededItems(items,failedIds){
    const failed=new Set((failedIds||[]).map(f=>JSON.stringify([f.accountId||'',f.id||''])));
    return items.filter(item=>!failed.has(managerItemKey(item)));
  }

  function managerItemKey(item){return JSON.stringify([item._cgxAccountId||'',item.conversation_id||item.id||'']);}
  function managerConversationId(item){return item.conversation_id||(!item._cgxShared?item.id:null)||null;}
  function managerWasDeleted(item){const id=managerConversationId(item);return managerDeletedDuringScan.has(`key:${managerItemKey(item)}`)||(id!=null&&managerDeletedDuringScan.has(`id:${id}`));}
  function managerSummary(item){
    const accountId=item._cgxAccountId||null;
    return{key:managerItemKey(item),conversationId:managerConversationId(item),title:item.title||'Untitled',updatedAt:timeMs(item.update_time||item.create_time),archived:!!item._cgxArchived,shared:!!item._cgxShared,project:item._cgxProjectTitle||'',pinned:!!item._cgxPinned,accountId,accountLabel:accountId?`Account · ${String(accountId).slice(0,8)}`:'Current account'};
  }
  const PICKER_CACHE_PREFIX='cgx-picker-cache-v1-';
  const PICKER_CACHE_MAX_BYTES=2500000;
  async function pickerCacheIdentity(){
    const session=await getSession(true);
    const accountIds=collectAccountIds(session).map(id=>id||'personal').sort();
    const user=session&&session.user||{};
    return await sha256Hex([user.id||user.email||user.email_address||'',...accountIds].join('|'));
  }
  function cacheManagerItem(item){
    return{
      id:item.id||item.conversation_id||null,
      conversation_id:item.conversation_id||null,
      title:String(item.title||'Untitled').slice(0,300),
      update_time:item.update_time??null,
      create_time:item.create_time??null,
      _cgxAccountId:item._cgxAccountId||null,
      _cgxArchived:!!item._cgxArchived,
      _cgxShared:!!item._cgxShared,
      _cgxShareId:item._cgxShareId||item.share_id||null,
      _cgxProjectId:item._cgxProjectId||null,
      _cgxProjectTitle:item._cgxProjectTitle||'',
      _cgxPinned:!!item._cgxPinned
    };
  }
  async function savePickerCache(){
    if(!managerListCache?.complete||!managerListCache.cacheIdentity)return false;
    try{
      const sorted=[...managerListCache.items].sort((a,b)=>timeMs(b.update_time||b.create_time)-timeMs(a.update_time||a.create_time));
      let count=Math.min(sorted.length,10000),entry;
      while(count>=0){
        const items=sorted.slice(0,count).map(cacheManagerItem);
        entry={version:1,accountFingerprint:managerListCache.cacheIdentity,updatedAt:Date.now(),items,truncated:count<sorted.length};
        const bytes=new TextEncoder().encode(JSON.stringify(entry)).byteLength;
        if(bytes<=PICKER_CACHE_MAX_BYTES||count===0)break;
        count=Math.floor(count*0.75);
      }
      await storageSet({[`${PICKER_CACHE_PREFIX}${managerListCache.cacheIdentity}`]:entry});
      managerListCache.cacheUpdatedAt=entry.updatedAt;
      managerListCache.cacheTruncated=entry.truncated;
      return true;
    }catch(_){
      return false;
    }
  }
  async function loadPickerCache(){
    try{
      const identity=await pickerCacheIdentity();
      if(managerListCache?.complete&&managerListCache.cacheIdentity===identity){
        return{found:true,accountFingerprint:identity,items:managerListCache.items.map(managerSummary).sort((a,b)=>b.updatedAt-a.updatedAt),updatedAt:managerListCache.cacheUpdatedAt||Date.now(),truncated:!!managerListCache.cacheTruncated};
      }
      const entry=await storageGet(`${PICKER_CACHE_PREFIX}${identity}`);
      if(!entry||entry.version!==1||entry.accountFingerprint!==identity||!Array.isArray(entry.items)){
        managerListCache=null;
        return{found:false,accountFingerprint:identity,items:null,updatedAt:0,truncated:false};
      }
      managerListCache={items:entry.items,projectsIndex:[],projectDeletionCandidates:[],accounts:[],complete:true,cacheIdentity:identity,cacheUpdatedAt:Number(entry.updatedAt)||0,cacheTruncated:!!entry.truncated};
      return{found:true,accountFingerprint:identity,items:managerListCache.items.map(managerSummary).sort((a,b)=>b.updatedAt-a.updatedAt),updatedAt:managerListCache.cacheUpdatedAt,truncated:managerListCache.cacheTruncated};
    }catch(_){managerListCache=null;return null;}
  }
  function publishPickerItems(rawItems){
    if(!rawItems||!rawItems.length)return;
    // Keyed by conversation id (see mergeListed): a workspace alias must not
    // show each conversation twice while the scan is still running.
    const byId=new Map((managerListCache&&managerListCache.items||[]).map(item=>[item.conversation_id||item.id,item]));
    const published=[];
    for(const item of rawItems){
      const id=item.conversation_id||item.id;if(!id||managerWasDeleted(item))continue;
      const prev=byId.get(id);
      const merged=prev?{...item,...prev,_cgxArchived:!!(prev._cgxArchived||item._cgxArchived),_cgxShared:!!(prev._cgxShared||item._cgxShared),_cgxPinned:!!(prev._cgxPinned||item._cgxPinned),_cgxShareId:prev._cgxShareId||item._cgxShareId,_cgxProjectId:prev._cgxProjectId||item._cgxProjectId,_cgxProjectTitle:prev._cgxProjectTitle||item._cgxProjectTitle}:item;
      byId.set(id,merged);published.push(merged);
    }
    managerListCache={...(managerListCache||{}),complete:false,items:[...byId.values()]};
    const state={...(progressState||{}),items:published.map(managerSummary)};
    for(const listener of progressListeners){try{listener(state);}catch(_){}}
  }
  async function managerList(){
    const identity=await pickerCacheIdentity();
    const prior=managerListCache?.cacheIdentity===identity?managerListCache:null;
    managerDeletedDuringScan.clear();
    managerListCache={items:prior?.items||[],projectsIndex:prior?.projectsIndex||[],accounts:prior?.accounts||[],complete:false,cacheIdentity:identity,cacheUpdatedAt:prior?.cacheUpdatedAt||0,cacheTruncated:!!prior?.cacheTruncated};
    const listed=await listAll({conversationLimit:0},label=>progressPercent(1,label),publishPickerItems);
    listed.items=listed.items.filter(item=>!managerWasDeleted(item));
    managerListCache={...listed,complete:true,cacheIdentity:identity,cacheUpdatedAt:Date.now(),cacheTruncated:false};
    await savePickerCache();
    progressPercent(100,`${listed.items.length} conversations ready to manage.`,listed.items.length,listed.items.length);
    const items=listed.items.map(managerSummary).sort((a,b)=>b.updatedAt-a.updatedAt);
    return{items,total:items.length};
  }
  async function deleteConversationPermanently(item){
    // A shared-link entry without conversation_id only carries the share id;
    // never send that to the conversation endpoint.
    const id=item.conversation_id||(item._cgxShared?null:item.id);
    if(!id)throw new Error('Only a shared link is known for this conversation; delete it from ChatGPT directly.');
    const url=`/backend-api/conversation/${encodeURIComponent(id)}`;
    const attempt=async init=>{try{await authFetch(url,0,item._cgxAccountId||null,false,init);return null;}catch(error){checkCancelled();return error;}};
    let error=await attempt({method:'DELETE'});
    // The web app deletes chats with PATCH {is_visible:false}; use it when
    // the endpoint does not accept DELETE.
    if(error&&(error.status===405||error.status===400)){
      error=await attempt({method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({is_visible:false})});
    }
    if(error){const failure=new Error(error.status?`HTTP ${error.status} while permanently deleting conversation.`:String(error.message||error));failure.status=error.status||null;throw failure;}
    return true;
  }
  async function autoDeleteExported(items,opts={}){
    const results=[];let deleted=0;
    const delay=Math.max(0,Math.min(30000,Number(opts.jexDelayMs??DEFAULT_JEX_CONVERSATION_DELAY_MS)||0));
    for(let i=0;i<items.length;i++){
      const item=items[i],key=managerItemKey(item),id=managerConversationId(item);
      if(jobCancelled){
        for(const skipped of items.slice(i))results.push({key:managerItemKey(skipped),conversationId:managerConversationId(skipped),title:skipped.title||'Untitled',ok:false,skipped:true,error:'Automatic deletion cancelled; this conversation was not deleted.'});
        break;
      }
      try{
        await deleteConversationPermanently(item);
        deleted++;
        managerDeletedDuringScan.add(`key:${key}`);
        if(id!=null)managerDeletedDuringScan.add(`id:${id}`);
        results.push({key,conversationId:id,title:item.title||'Untitled',ok:true});
        if(managerListCache)managerListCache={...managerListCache,items:managerListCache.items.filter(candidate=>!managerWasDeleted(candidate))};
        if(pendingDeletion){const remaining=pendingDeletion.items.filter(candidate=>!managerWasDeleted(candidate));pendingDeletion=remaining.length?{...pendingDeletion,items:remaining}:null;}
      }catch(error){
        const cancelled=jobCancelled||error.name==='AbortError';
        results.push({key,conversationId:id,title:item.title||'Untitled',ok:false,error:cancelled?'Deletion interrupted; check this conversation in ChatGPT.':redactDiagnosticText(error.message||error),status:error.status||null});
        if(cancelled){
          for(const skipped of items.slice(i+1))results.push({key:managerItemKey(skipped),conversationId:managerConversationId(skipped),title:skipped.title||'Untitled',ok:false,skipped:true,error:'Automatic deletion cancelled; this conversation was not deleted.'});
          break;
        }
      }
      progressPercent(Math.round((i+1)*100/items.length),`Automatic deletion: ${deleted}/${items.length} conversations deleted`,i+1,items.length);
      if(i+1<items.length&&!jobCancelled){try{await jobSleep(delay);}catch(error){if(!jobCancelled)throw error;}}
    }
    return results;
  }
  async function autoDeleteProjectsAfterExport(projects,exportedItems,opts={}){
    if(!opts.autoDeleteProjectsAfterExport)return[];
    if(opts.conversationLimit||opts.incremental)return[{name:'Projects',ok:false,skipped:true,error:'Projects were kept because limited or incremental exports cannot guarantee that every project conversation was exported.'}];
    const exportedIds=new Set(exportedItems.map(managerItemKey));
    const seen=new Set(),results=[];
    for(let index=0;index<(projects||[]).length;index++){
      const project=projects[index];
      if(jobCancelled){
        for(const skipped of projects.slice(index))results.push({id:skipped.id,name:skipped.name,ok:false,skipped:true,error:'Project deletion cancelled; verify its status in ChatGPT.'});
        break;
      }
      const key=`${project.workspace_id||''}:${project.id}`;
      if(!project.id||seen.has(key))continue;
      seen.add(key);
      if(!String(project.id).startsWith('g-p-')){
        results.push({id:project.id,name:project.name,ok:false,skipped:true,error:'Project was kept because its identifier is not a ChatGPT project ID.'});
        continue;
      }
      const conversationIds=Array.isArray(project.conversation_ids)?project.conversation_ids:[];
      if(!project.conversations_complete||conversationIds.some(id=>!exportedIds.has(JSON.stringify([project.workspace_id||'',id])))){
        results.push({id:project.id,name:project.name,ok:false,skipped:true,error:'Project kept because its full conversation list was unavailable or at least one conversation was not exported successfully.'});
        continue;
      }
      try{
        await authFetch(`/backend-api/gizmos/${encodeURIComponent(project.id)}`,0,project.workspace_id||null,true,{method:'DELETE'});
        results.push({id:project.id,name:project.name,ok:true});
      }catch(error){
        const cancelled=jobCancelled||error.name==='AbortError';
        results.push({id:project.id,name:project.name,ok:false,error:cancelled?'Deletion was interrupted; verify this project in ChatGPT.':redactDiagnosticText(error.message||error),status:error.status||null});
        if(cancelled){
          for(const skipped of projects.slice(index+1))results.push({id:skipped.id,name:skipped.name,ok:false,skipped:true,error:'Project deletion cancelled; verify its status in ChatGPT.'});
          break;
        }
      }
      progressPercent(Math.round(results.length*100/Math.max(projects.length,1)),`Deleting projects: ${results.filter(item=>item.ok).length}/${projects.length} deleted`,results.length,projects.length);
    }
    return results;
  }
  function defaultExportOptions(options={}){
    const opts={md:true,html:true,images:true,files:true,json:false,thinking:false,embeddedMd:false,modernEmbeddedMd:false,branches:false,checksums:true,incremental:false,partSizeMB:1024,...options};
    opts.modernEmbeddedMd=opts.format==='jex'||!!opts.modernEmbeddedMd;
    opts.jexRichHtml=!!opts.jexRichHtml && opts.format!=='jex';
    opts.jexCompactHtml=opts.format==='jex'||!!opts.jexCompactHtml;
    opts.embeddedMd=!!(opts.embeddedMd||opts.modernEmbeddedMd);
    if(opts.embeddedMd&&!opts.md)opts.md=true;
    return opts;
  }
  async function managerRun(msg){
    if(!managerListCache&&!pendingDeletion)throw new Error('Load the conversation list again before running actions.');
    const byKey=new Map([...(pendingDeletion?pendingDeletion.items:[]),...(managerListCache?managerListCache.items:[])].map(item=>[managerItemKey(item),item]));
    const tasks=(Array.isArray(msg.actions)?msg.actions:[]).filter(x=>x&&['export','delete','export-delete'].includes(x.action)).map(x=>({requestKey:x.key,item:byKey.get(x.key),action:x.action})).filter(x=>x.item);
    if(!tasks.length)throw new Error('No valid conversation actions were selected.');
    const exportTasks=tasks.filter(x=>x.action==='export'||x.action==='export-delete');
    const deleteTasks=tasks.filter(x=>x.action==='delete'||x.action==='export-delete');
    let exportResult=null,exportError=null,backedUpKeys=new Set();
    if(exportTasks.length){
      const ids=new Set(exportTasks.map(x=>managerItemKey(x.item)));
      const selected={...managerListCache,items:managerListCache.items.filter(item=>ids.has(managerItemKey(item)))};
      try{
        exportResult=await exportAll(defaultExportOptions(msg.options||{}),selected);
        backedUpKeys=new Set(exportResult.exportedItems.map(managerItemKey));
    }catch(error){checkCancelled();exportError=redactDiagnosticText(error.message||error);}
    }
    const deleteResults=[];
    let completedDeletes=0;
    for(const task of deleteTasks){
      checkCancelled();
      const key=managerItemKey(task.item);
      if(task.action==='export-delete'&&(exportError||!backedUpKeys.has(key))){
        deleteResults.push({key,requestKey:task.requestKey,conversationId:managerConversationId(task.item),title:task.item.title||'Untitled',ok:false,skipped:true,error:exportError?'Not deleted because the export did not complete.':'Not deleted because its backup was incomplete or skipped.'});
        continue;
      }
      if(task.action==='export-delete'&&!allDownloadsVerified){
        deleteResults.push({key,requestKey:task.requestKey,conversationId:managerConversationId(task.item),title:task.item.title||'Untitled',ok:false,skipped:true,error:'Not deleted because the browser did not confirm that the export file was saved.'});
        continue;
      }
      try{
        await deleteConversationPermanently(task.item);
        deleteResults.push({key,requestKey:task.requestKey,conversationId:managerConversationId(task.item),title:task.item.title||'Untitled',ok:true});
        completedDeletes++;
      }catch(error){
        checkCancelled();
        deleteResults.push({key,requestKey:task.requestKey,conversationId:managerConversationId(task.item),title:task.item.title||'Untitled',ok:false,error:redactDiagnosticText(error.message||error),status:error.status||null});
      }
      progressPercent(5+Math.round(90*deleteResults.length/Math.max(deleteTasks.length,1)),`Permanently deleted ${completedDeletes}/${deleteTasks.length} selected conversations…`,deleteResults.length,deleteTasks.length);
      await sleep(Math.max(0,Math.min(30000,Number((msg.options&&msg.options.jexDelayMs)??2000)||0)));
    }
    if(managerListCache){
      const removed=new Set(deleteResults.filter(x=>x.ok).map(x=>x.key));
      for(const entry of deleteResults.filter(x=>x.ok)){
        managerDeletedDuringScan.add(`key:${entry.key}`);
        if(entry.conversationId!=null)managerDeletedDuringScan.add(`id:${entry.conversationId}`);
      }
      managerListCache={...managerListCache,items:managerListCache.items.filter(item=>!managerWasDeleted(item))};
      await savePickerCache();
    }
    if(pendingDeletion){
      pendingDeletion={...pendingDeletion,items:pendingDeletion.items.filter(item=>!managerWasDeleted(item))};
      if(!pendingDeletion.items.length)pendingDeletion=null;
    }
    return{exportResult,exportError,deleteResults};
  }

  function runBusyJob(kind,jobFactory){
    if(busy)return Promise.resolve({ok:false,error:'Another export or conversation action is already running in this tab.'});
    busy=true;busyKind=kind;jobCancelled=false;allDownloadsVerified=true;activityState=[];liveFailureDetails=[];lastProgressFailureCount=0;progressState={percent:0,label:`Starting ${kind}…`,done:null,total:null,updatedAt:Date.now()};
    jobAbortController=new AbortController();
    return Promise.resolve().then(jobFactory).then(result=>({ok:true,...result})).catch(error=>{const cancelled=jobCancelled||error.name==='AbortError';if(cancelled)progressPercent(progressState?progressState.percent:0,`${kind} cancelled. You can start a new action.`);return{ok:false,cancelled,error:cancelled?'Export cancelled by user. You can start a new export.':redactDiagnosticText(error.message||error),diagnostics:cancelled?null:diagnosticSnapshot({error})};}).finally(()=>{if(concurrentActionBusy){busy=true;busyKind='selected conversation actions';}else{busy=false;busyKind='';jobAbortController=null;}});
  }
  function concurrentListAction(actions,options){
    if(concurrentActionBusy)return Promise.resolve({ok:false,error:'Another conversation action is already running.'});
    concurrentActionBusy=true;
    return Promise.resolve().then(()=>managerRun({actions,options})).then(result=>({ok:true,...result})).catch(error=>{const cancelled=jobCancelled||error.name==='AbortError';if(cancelled)progressPercent(progressState?progressState.percent:0,'Scan and selected action cancelled.');return{ok:false,cancelled,error:cancelled?'Scan and selected action cancelled.':redactDiagnosticText(error.message||error),diagnostics:cancelled?null:diagnosticSnapshot({error})};}).finally(()=>{concurrentActionBusy=false;if(busyKind==='selected conversation actions'){busy=false;busyKind='';jobAbortController=null;}});
  }
  function withBusyJob(sendResponse,kind,jobFactory){
    runBusyJob(kind,jobFactory).then(sendResponse);
    return true;
  }
  function cancelJob(){
    if(!busy)return{ok:false,error:'No running job to cancel.'};
    jobCancelled=true;
    if(jobAbortController)jobAbortController.abort();
    if(progressState)progressState={...progressState,label:'Cancellation requested; finishing the current request safely…',updatedAt:Date.now()};
    progressPercent(progressState?progressState.percent:0,'Cancellation requested; finishing the current request safely…');
    return{ok:true};
  }

  // Internal bridge for the in-page conversation picker (src/picker.js). It
  // lives in the extension's isolated world, so the ChatGPT page cannot see it.
  globalThis.CGX_core={
    isBusy:()=>busy,
    isListing:()=>busy&&busyKind==='conversation list',
    progress:()=>progressState,
    hasCachedList:()=>!!(managerListCache&&managerListCache.complete),
    cachedItems:()=>managerListCache?managerListCache.items.map(managerSummary).sort((a,b)=>b.updatedAt-a.updatedAt):null,
    loadCachedList:loadPickerCache,
    // Conversations exported by the last history export, kept so the user
    // can choose to delete them afterwards (never automatically).
    pendingDeletion:()=>pendingDeletion?{format:pendingDeletion.format,count:pendingDeletion.count,failed:pendingDeletion.failed,items:pendingDeletion.items.map(managerSummary).sort((a,b)=>b.updatedAt-a.updatedAt)}:null,
    listConversations:()=>runBusyJob('conversation list',managerList),
    runActions:(actions,options)=>busy&&busyKind==='conversation list'?concurrentListAction(actions,options):runBusyJob('selected conversation actions',()=>managerRun({actions,options})),
    cancel:cancelJob,
    onProgress(listener){progressListeners.add(listener);return()=>progressListeners.delete(listener);}
  };

  // The export is built in this tab's memory: reloading or closing the tab
  // would lose it, so ask the browser to confirm while a job is running.
  // Navigating inside ChatGPT does not reload the page and is not affected.
  addEventListener('beforeunload',event=>{if(!busy)return;event.preventDefault();event.returnValue='';});

  api.runtime.onMessage.addListener((msg,_sender,sendResponse)=>{
    if(msg.type==='cgx-cancel-job'){sendResponse(cancelJob());return false;}
    // Safari popovers cannot save blob downloads, so the popup asks the ChatGPT tab to do it.
    if(msg.type==='cgx-download-text'){
      try {
        const a=document.createElement('a');
        const url=URL.createObjectURL(new Blob([String(msg.text||'')],{type:msg.mime||'text/plain;charset=utf-8'}));
        a.href=url;
        a.download=String(msg.filename||'download.txt');
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(()=>URL.revokeObjectURL(url),30000);
        sendResponse({ok:true});
      } catch(e) { sendResponse({ok:false,error:String((e&&e.message)||e)}); }
      return false;
    }
    if(msg.type==='cgx-open-picker'){
      if(typeof globalThis.CGX_openPicker!=='function'){sendResponse({ok:false,error:'The conversation picker is not loaded. Reload the ChatGPT tab.'});return false;}
      globalThis.CGX_openPicker(msg.formats||{},msg.format||'both',{review:!!msg.review});
      sendResponse({ok:true});return false;
    }
    if(msg.type==='cgx-ping'){const t=currentTarget();storageGet('cgx-last-full-export').then(last=>sendResponse({ok:true,busy,hasConversation:!!t,lastExport:last||null,progress:progressState,activity:activityState,failures:liveFailureDetails,lastJob:lastExportState}));return true;}
    if(msg.type==='cgx-manager-list')return withBusyJob(sendResponse,'conversation list',managerList);
    if(msg.type==='cgx-manager-run')return withBusyJob(sendResponse,'selected conversation actions',()=>managerRun(msg));
    if(msg.type!=='cgx-export-current'&&msg.type!=='cgx-export-all')return false;
    if(busy){sendResponse({ok:false,error:'An export is already running in this tab.',diagnostics:diagnosticSnapshot({error:{message:'Export already running.'}})});return false;}
    const opts={md:true,html:true,images:true,files:true,json:false,thinking:false,embeddedMd:false,modernEmbeddedMd:false,branches:false,checksums:true,incremental:false,partSizeMB:1024,...(msg.options||{})};
    opts.modernEmbeddedMd = opts.format === 'jex' || !!opts.modernEmbeddedMd;
    opts.jexRichHtml = !!opts.jexRichHtml && opts.format !== 'jex';
    opts.jexCompactHtml = opts.format === 'jex' || !!opts.jexCompactHtml;
    opts.embeddedMd = !!(opts.embeddedMd || opts.modernEmbeddedMd);
    if(opts.embeddedMd&&!opts.md) opts.md=true;
    resetDiagnostics(msg.type,opts);
    if(!opts.md&&!opts.html){sendResponse({ok:false,error:'Choisis au moins un format.',diagnostics:diagnosticSnapshot({error:{message:'No export format selected.'}})});return false;}
    busy=true;jobCancelled=false;allDownloadsVerified=true;jobAbortController=new AbortController();activityState=[];liveFailureDetails=[];lastProgressFailureCount=0;progressState={percent:0,label:'Starting export…',done:null,total:null,updatedAt:Date.now()};lastExportState=null;
    if(msg.type==='cgx-export-all')pendingDeletion=null;
    const job=msg.type==='cgx-export-current'?(opts.rawOnly?exportCurrentJson():exportCurrent(opts)):exportAll(opts);
    job.then(async r=>{
      const hasIssues=!!(r.failed||r.imageFailures||r.fileFailures||!allDownloadsVerified);
      diag('export.complete',{count:r.count||0,failed:r.failed||0,imageFailures:r.imageFailures||0,fileFailures:r.fileFailures||0,parts:r.parts||0,download_verified:allDownloadsVerified});
      const exportedItems=r.exportedItems||[];delete r.exportedItems;
      if(msg.type==='cgx-export-all'&&exportedItems.length){
        if(allDownloadsVerified)pendingDeletion={items:exportedItems,format:opts.format||'both',count:exportedItems.length,failed:r.failed||0,downloadVerified:allDownloadsVerified};
        r.reviewCount=pendingDeletion?exportedItems.length:0;
        if(opts.autoDeleteAfterExport){
          if(!allDownloadsVerified){
            const reason='Not deleted because the browser did not confirm that the export file was saved. Review the browser downloads and delete manually if the backup is complete.';
            r.autoDeleteResults=exportedItems.map(item=>({key:managerItemKey(item),conversationId:managerConversationId(item),title:item.title||'Untitled',ok:false,skipped:true,error:reason}));
            if(opts.autoDeleteProjectsAfterExport)r.autoDeleteProjectResults=(r.projectDeletionCandidates||[]).map(project=>({id:project.id,name:project.name||'Project',ok:false,skipped:true,error:reason}));
          }else{
            progressPercent(1,`Browser confirmed the export download. Starting automatic deletion of ${exportedItems.length} successfully exported conversations…`,0,exportedItems.length);
            try{r.autoDeleteResults=await autoDeleteExported(exportedItems,opts);}catch(error){r.autoDeleteError=redactDiagnosticText(error.message||error);r.autoDeleteResults=exportedItems.map(item=>({key:managerItemKey(item),conversationId:managerConversationId(item),title:item.title||'Untitled',ok:false,skipped:true,error:r.autoDeleteError}));}
            if(opts.autoDeleteProjectsAfterExport){
              try{r.autoDeleteProjectResults=await autoDeleteProjectsAfterExport(r.projectDeletionCandidates||[],exportedItems,opts);}catch(error){r.autoDeleteProjectError=redactDiagnosticText(error.message||error);r.autoDeleteProjectResults=[{name:'Projects',ok:false,error:r.autoDeleteProjectError}];}
            }
          }
          r.reviewCount=pendingDeletion?pendingDeletion.items.length:0;
        }
        if(typeof globalThis.CGX_historyExportDone==='function')try{globalThis.CGX_historyExportDone({autoDeleteResults:r.autoDeleteResults||null,autoDeleteProjectResults:r.autoDeleteProjectResults||null,remainingCount:r.reviewCount,downloadVerified:allDownloadsVerified});}catch(_){}
      }
      delete r.projectDeletionCandidates;
      const autoDeleteResults=r.autoDeleteResults||[];
      const autoDeleteProjectResults=r.autoDeleteProjectResults||[];
      lastExportState={finishedAt:Date.now(),ok:true,count:r.count||0,failed:r.failed||0,imageFailures:r.imageFailures||0,fileFailures:r.fileFailures||0,parts:r.parts||0,joplinHistory:!!r.joplinHistory,joplin:!!r.joplin,downloadVerified:allDownloadsVerified,reviewCount:r.reviewCount||0,autoDeleteRequested:!!opts.autoDeleteAfterExport,autoDeleted:autoDeleteResults.filter(x=>x.ok).length,autoDeleteFailed:autoDeleteResults.filter(x=>!x.ok).length,autoDeleteProjectsRequested:!!opts.autoDeleteProjectsAfterExport&&Array.isArray(r.autoDeleteProjectResults),autoDeletedProjects:autoDeleteProjectResults.filter(x=>x.ok).length,autoDeleteProjectsFailed:autoDeleteProjectResults.filter(x=>!x.ok).length};
      sendResponse({ok:true,...r,diagnostics:hasIssues?diagnosticSnapshot({result:{failed:r.failed||0,image_failures:r.imageFailures||0,file_failures:r.fileFailures||0,parts:r.parts||0,download_verified:allDownloadsVerified}}):null});
    }).catch(e=>{
      diag('export.failure',{error:e});
      const cancelled=e.name==='AbortError';
      lastExportState={finishedAt:Date.now(),ok:false,cancelled,error:redactDiagnosticText(e.message||e)};
      if(cancelled)progressPercent(progressState?progressState.percent:0,'Export cancelled. You can start a new export.');
      sendResponse({ok:false,cancelled,error:redactDiagnosticText(e.message||e),diagnostics:cancelled?null:diagnosticSnapshot({error:e})});
    }).finally(()=>{busy=false;jobAbortController=null;});return true;
  });
})();
