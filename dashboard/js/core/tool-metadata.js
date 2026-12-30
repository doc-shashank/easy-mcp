const TOOL_ICON_CAT = {
  read_files: 'read', file_outline: 'read', list_directory: 'read',
  search_files: 'read', find_files: 'read',
  project_summary: 'read',
  write_files: 'write', edit_files: 'write', delete_file: 'write',
  move_file: 'write', set_project: 'workflow',
  execute_command: 'shell', background_job: 'shell', run_preset: 'shell',
  dotnet_build: 'csharp', dotnet_test: 'csharp', dotnet_format: 'csharp', dotnet_project: 'csharp',
  cargo_check: 'rust', cargo_build: 'rust', cargo_test: 'rust', cargo_lint: 'rust',
  node_script: 'node', node_test: 'node', node_typecheck: 'node',
  python_test: 'python', python_lint: 'python', python_typecheck: 'python',
  available_paths: 'cli', execute: 'cli',
  git: 'git',
  fetch_url: 'web',
  batch: 'workflow',
  batch_read: 'workflow'
};

const TOOL_ICONS = {
  read_files: '<path d="M15 2H9a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V6z"/><path d="M5 8H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1"/><line x1="11" y1="10" x2="15" y2="10"/>',
  file_outline: '<path d="M21 12h-8"/><path d="M21 6H8"/><path d="M21 18h-8"/><path d="M3 6v4c0 1.1.9 2 2 2h3"/><path d="M3 10v6c0 1.1.9 2 2 2h3"/>',
  list_directory: '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
  search_files: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><circle cx="11.5" cy="14.5" r="2.5"/><path d="M13.3 16.3 15 18"/>',
  find_files: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><circle cx="12" cy="13" r="2.5"/><path d="m13.8 14.8 1.7 1.7"/>',
  project_summary: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
  write_files: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  edit_files: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/><path d="M15 5l3 3"/>',
  delete_file: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
  move_file: '<polyline points="17 2 21 6 17 10"/><path d="M3 6h18"/><polyline points="7 22 3 18 7 14"/><path d="M21 18H3"/>',
  set_project: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="9 14 12 11 15 14"/><line x1="12" y1="11" x2="12" y2="17"/>',
  execute_command: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  background_job: '<polygon points="6 3 20 12 6 21 6 3"/>',
  run_preset: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  git: '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  fetch_url: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  dotnet_build: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  dotnet_test: '<path d="M9 3h6"/><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3"/><path d="M8.5 14h7"/>',
  dotnet_format: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="6" y1="18" x2="20" y2="18"/>',
  dotnet_project: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
  cargo_check: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  cargo_build: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  cargo_test: '<path d="M9 3h6"/><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3"/><path d="M8.5 14h7"/>',
  cargo_lint: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  node_script: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  node_test: '<path d="M9 3h6"/><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3"/><path d="M8.5 14h7"/>',
  node_typecheck: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  python_test: '<path d="M9 3h6"/><path d="M10 3v5.4a2 2 0 0 1-.4 1.2L5 16a3 3 0 0 0 2.4 4.8h9.2A3 3 0 0 0 19 16l-4.6-6.4a2 2 0 0 1-.4-1.2V3"/><path d="M8.5 14h7"/>',
  python_lint: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="6" y1="18" x2="20" y2="18"/>',
  python_typecheck: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
  available_paths: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="8 13 10.5 15.5 8 18"/><line x1="13" y1="18" x2="16.5" y2="18"/>',
  execute: '<rect x="2" y="4" width="20" height="16" rx="2"/><polyline points="7 9 10 12 7 15"/><line x1="12" y1="15" x2="17" y2="15"/>',
  batch: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><path d="M10 6.5h4"/><path d="M17.5 10v4"/><path d="M6.5 10v7.5H14"/>',
  batch_read: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><path d="M10 6.5h4"/><path d="M17.5 10v4"/><path d="M6.5 10v7.5H14"/>'
};
const FALLBACK_TOOL_ICON = '<circle cx="12" cy="12" r="4"/>';

function isBatchToolName(tool){
  return tool === 'batch' || tool === 'batch_read';
}

function toolIconSvg(name, extraClass){
  const cat = TOOL_ICON_CAT[name] || '';
  const cls = 'tool-ico' + (cat ? ' ico-' + cat : '') + (extraClass ? ' ' + extraClass : '');
  const inner = TOOL_ICONS[name] || FALLBACK_TOOL_ICON;
  return '<span class="' + cls + '" aria-hidden="true">' +
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    inner + '</svg></span>';
}

function spinnerIconSvg(){
  return '<span class="call-spinner" aria-hidden="true">' +
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">' +
    '<path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg></span>';
}

function formatDetachedJobLabel(jobId){
  const raw = String(jobId ?? '').trim();
  if (!raw) return 'Job';
  if (/^job#/i.test(raw)) return 'Job#' + raw.slice(4);
  if (/^\d+$/.test(raw)) return 'Job#' + raw;
  return raw;
}

function tunnelProviderIconSvg(provider, size){
  const px = Number(size) || 14;
  if (provider === 'cloudflare') {
    return '<span class="tun-ico tun-ico-cf" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none">' +
      '<path fill="#F38020" d="M16.5088 16.8447c.1475-.5068.0908-.9707-.1553-1.3154-.2246-.3164-.6045-.499-1.0615-.5205l-8.6592-.1123a.1559.1559 0 0 1-.1333-.0713c-.0283-.042-.0351-.0986-.021-.1553.0278-.084.1123-.1484.2036-.1562l8.7359-.1123c1.0351-.0489 2.1601-.8868 2.5537-1.9136l.499-1.3013c.0215-.0561.0293-.1128.0147-.168-.5625-2.5463-2.835-4.4453-5.5499-4.4453-2.5039 0-4.6284 1.6177-5.3876 3.8614-.4927-.3658-1.1187-.5625-1.794-.499-1.2026.119-2.1665 1.083-2.2861 2.2856-.0283.31-.0069.6128.0635.894C1.5683 13.171 0 14.7754 0 16.752c0 .1748.0142.3515.0352.5273.0141.083.0844.1475.1689.1475h15.9814c.0909 0 .1758-.0645.2032-.1553l.12-.4268z"/>' +
      '<path fill="#FAAE40" d="M19.2656 11.2813c-.0771 0-.1611 0-.2383.0112-.0566 0-.1054.0415-.127.0976l-.3378 1.1744c-.1475.5068-.0918.9707.1543 1.3164.2256.3164.6055.498 1.0625.5195l1.8437.1133c.0557 0 .1055.0263.1329.0703.0283.043.0351.1074.0214.1562-.0283.084-.1132.1485-.204.1553l-1.921.1123c-1.041.0488-2.1582.8867-2.5527 1.914l-.1406.3585c-.0283.0713.0215.1416.0986.1416h6.5977c.0771 0 .1474-.0489.169-.126.1122-.4082.1757-.837.1757-1.2803 0-2.6025-2.125-4.727-4.7344-4.727z"/>' +
      '</svg></span>';
  }
  if (provider === 'funnel' || provider === 'tailscale') {
    return '<span class="tun-ico tun-ico-ts" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="currentColor">' +
      '<circle cx="5" cy="5" r="2.1" opacity="0.35"/><circle cx="12" cy="5" r="2.1" opacity="0.35"/><circle cx="19" cy="5" r="2.1" opacity="0.35"/>' +
      '<circle cx="5" cy="12" r="2.1"/><circle cx="12" cy="12" r="2.1"/><circle cx="19" cy="12" r="2.1"/>' +
      '<circle cx="5" cy="19" r="2.1" opacity="0.35"/><circle cx="12" cy="19" r="2.1" opacity="0.35"/><circle cx="19" cy="19" r="2.1" opacity="0.35"/>' +
      '</svg></span>';
  }
  return '<span class="tun-ico tun-ico-local" aria-hidden="true">' +
    '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="4" width="18" height="12" rx="2"/><line x1="2" y1="20" x2="22" y2="20"/>' +
    '</svg></span>';
}

function detectClientProviderId(name, hosts){
  const hostStr = Array.isArray(hosts) ? hosts.filter(Boolean).join(' ') : String(hosts || '');
  const s = [name || '', hostStr].join(' ');
  if (/gemini|bard|google-?ai|aistudio|makersuite|antigravity|gemini\.google\.com/i.test(s)) return 'gemini';
  if (/claude|anthropic|claude\.ai/i.test(s)) return 'claude';
  if (/chatgpt|openai|codex|chatgpt\.com/i.test(s)) return 'openai';
  if (/cursor/i.test(s)) return 'cursor';
  if (/vs\s*code|visual studio code|copilot/i.test(s)) return 'vscode';
  if (/windsurf|codeium/i.test(s)) return 'windsurf';
  return 'mcp';
}

function clientProviderIconSvg(provider, size){
  const px = Number(size) || 13;
  if (provider === 'gemini') {
    return '<span class="prov-ico prov-ico-gemini" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="currentColor">' +
      '<path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10Z"/>' +
      '</svg></span>';
  }
  if (provider === 'claude') {
    return '<span class="prov-ico prov-ico-claude" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">' +
      '<line x1="12" y1="3" x2="12" y2="21"/><line x1="3" y1="12" x2="21" y2="12"/>' +
      '<line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/><line x1="18.4" y1="5.6" x2="5.6" y2="18.4"/>' +
      '</svg></span>';
  }
  if (provider === 'openai') {
    return '<span class="prov-ico prov-ico-openai" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
      '<polygon points="12 2.8 19.8 7.3 19.8 16.7 12 21.2 4.2 16.7 4.2 7.3 12 2.8"/>' +
      '<circle cx="12" cy="12" r="3"/>' +
      '</svg></span>';
  }
  if (provider === 'cursor') {
    return '<span class="prov-ico prov-ico-cursor" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<polygon points="5 3 19 12 12 13.5 9.5 20.5 5 3"/>' +
      '</svg></span>';
  }
  if (provider === 'vscode') {
    return '<span class="prov-ico prov-ico-vscode" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">' +
      '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>' +
      '</svg></span>';
  }
  if (provider === 'windsurf') {
    return '<span class="prov-ico prov-ico-windsurf" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M3 16c3-6 7-9 12-9-2 4-1 7 6 9-6 2-12 2-18 0Z"/>' +
      '</svg></span>';
  }
  return '<span class="prov-ico prov-ico-mcp" aria-hidden="true">' +
    '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>' +
    '</svg></span>';
}
