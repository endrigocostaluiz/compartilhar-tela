'use strict';

// ---------- Configuração ----------
const MAX_ESPECTADORES = 10;
const MAX_DIRETOS = 3; // conexões que o host codifica; os demais recebem repassado por outro espectador
const MAX_FILHOS = 3; // quantos espectadores cada repassador atende
const PREFIXO_ID = 'ctela-'; // evita colisão de IDs no servidor público do PeerJS
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I
const RESOLUCOES = { 480: [854, 480], 720: [1280, 720], 1080: [1920, 1080] };

// STUN público. Para conexões que não fecham direto, dá para acrescentar um TURN
// próprio guardando em localStorage 'iceExtra' um JSON, ex.:
// [{"urls":"turn:meu.servidor:3478","username":"u","credential":"s"}]
function iceServers() {
  const base = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
  try {
    const extra = JSON.parse(localStorage.getItem('iceExtra') || '[]');
    if (Array.isArray(extra)) base.push(...extra);
  } catch {}
  return base;
}

// ---------- Qualidade ----------
// Escolha do usuário (resolução/fps/áudio), guardada entre visitas.
const escolha = { res: 720, fps: 60, audio: true, auto: false, repasse: true, audioModo: 'captura', appsSel: [], appsModo: 'incluir' };
try { Object.assign(escolha, JSON.parse(localStorage.getItem('escolha') || '{}')); } catch {}
// Padrões (primeira visita): 720p, 60 fps, todo o áudio, ajuste automático desligado.
// Depois disso, vale sempre a última escolha do usuário (inclusive os aplicativos de áudio).
if (!['captura', 'aplicativos', 'nenhum'].includes(escolha.audioModo)) escolha.audioModo = 'captura';
if (!/Windows/i.test(navigator.userAgent) && escolha.audioModo === 'aplicativos') escolha.audioModo = 'captura'; // assistente só existe no Windows
escolha.audio = escolha.audioModo !== 'nenhum';
if (!Array.isArray(escolha.appsSel)) escolha.appsSel = [];
if (escolha.appsModo !== 'excluir') escolha.appsModo = 'incluir';

// Bitrate-base ≈ pixels × fps × 0,075 bits/pixel (720p30 ≈ 2 Mbps).
function kbpsBase(res, fps) {
  const [w, h] = RESOLUCOES[res];
  return Math.round((w * h * fps * 0.075) / 1000);
}

// Níveis de degradação automática (0 = qualidade escolhida). Cada nível reduz bitrate, fps e resolução.
const NIVEIS = [
  { f: 1,   fpsMax: 60, esc: 1 },
  { f: 0.7, fpsMax: 60, esc: 1 },
  { f: 0.5, fpsMax: 30, esc: 1.25 },
  { f: 0.35, fpsMax: 24, esc: 1.5 },
  { f: 0.2, fpsMax: 15, esc: 2 },
];

// Reduz conforme o nº de espectadores (o upload de quem compartilha é o gargalo)
// e conforme o nível de degradação causado pela rede. Só com o ajuste automático ligado:
// desligado, vale exatamente a resolução e o fps escolhidos.
function perfil(n) {
  const auto = escolha.auto !== false;
  const nivel = host && auto ? host.nivel || 0 : 0;
  const N = NIVEIS[nivel];
  const base = kbpsBase(escolha.res, escolha.fps);
  let fator = 1, escala = 1;
  if (auto && n >= 7) { fator = 0.5; escala = escolha.res >= 720 ? 1.5 : 1; }
  else if (auto && n >= 4) fator = 0.7;
  const kbps = Math.max(150, Math.round(base * fator * N.f));
  const fps = Math.min(escolha.fps, N.fpsMax);
  escala *= N.esc;
  const alt = Math.round(RESOLUCOES[escolha.res][1] / escala);
  const mbps = kbps >= 1000 ? (kbps / 1000).toFixed(1).replace('.', ',') + ' Mbps' : kbps + ' kbps';
  return { kbps, fps, escala, nivel, rotulo: `${alt}p · ${fps} fps · ${mbps}`, curto: `${alt}p·${fps}` };
}

// Opus em estéreo e 128 kbps com correção de perdas: som de jogo/música com mais fidelidade (o padrão é mono-ish, ~32 kbps).
function ajustarOpus(linhas) {
  const ini = linhas.findIndex((l) => l.startsWith('m=audio'));
  if (ini < 0) return linhas;
  let fim = linhas.findIndex((l, i) => i > ini && l.startsWith('m='));
  if (fim < 0) fim = linhas.length;
  const bloco = linhas.slice(ini, fim);
  const rtp = bloco.findIndex((l) => /^a=rtpmap:\d+ opus\/48000\/2/i.test(l));
  if (rtp < 0) return linhas;
  const pt = bloco[rtp].match(/^a=rtpmap:(\d+)/)[1];
  const ajustes = { stereo: '1', 'sprop-stereo': '1', maxaveragebitrate: '128000', useinbandfec: '1' };
  const fmtp = bloco.findIndex((l) => l.startsWith(`a=fmtp:${pt} `));
  const params = new Map();
  if (fmtp >= 0) bloco[fmtp].slice(`a=fmtp:${pt} `.length).split(';').forEach((p) => { const [k, v] = p.split('='); if (k) params.set(k.trim(), v); });
  Object.entries(ajustes).forEach(([k, v]) => params.set(k, v));
  const nova = `a=fmtp:${pt} ` + [...params].map(([k, v]) => (v === undefined ? k : `${k}=${v}`)).join(';');
  if (fmtp >= 0) bloco[fmtp] = nova; else bloco.splice(rtp + 1, 0, nova);
  return [...linhas.slice(0, ini), ...bloco, ...linhas.slice(fim)];
}

// Ajusta o SDP do vídeo: prefere H.264 (codificação por hardware na maioria dos PCs)
// e define bitrate inicial/mínimo, senão o WebRTC começa em ~300 kbps e fica borrado.
function ajustarSdp(sdp, kbps) {
  const linhas = ajustarOpus(sdp.split('\r\n'));
  const ini = linhas.findIndex((l) => l.startsWith('m=video'));
  if (ini < 0) return sdp;
  let fim = linhas.findIndex((l, i) => i > ini && l.startsWith('m='));
  if (fim < 0) fim = linhas.length;
  const bloco = linhas.slice(ini, fim);

  // coloca os payloads H.264 na frente da lista de preferência
  const h264 = [];
  bloco.forEach((l) => {
    const m = l.match(/^a=rtpmap:(\d+) H264\/90000/);
    if (m) h264.push(m[1]);
  });
  const pts = bloco[0].split(' ');
  let fmts = pts.slice(3);
  if (h264.length) fmts = [...h264.filter((p) => fmts.includes(p)), ...fmts.filter((p) => !h264.includes(p))];
  bloco[0] = [...pts.slice(0, 3), ...fmts].join(' ');

  // início em 60% do alvo e mínimo baixo: com internet ruim o navegador precisa poder descer
  // bastante, senão ele insiste em enviar mais do que a rede aguenta e a imagem trava.
  const extra = `x-google-start-bitrate=${Math.round(kbps * 0.6)};x-google-min-bitrate=${Math.min(150, Math.round(kbps * 0.15))}`;
  const comFmtp = new Set();
  for (let i = 0; i < bloco.length; i++) {
    const m = bloco[i].match(/^a=fmtp:(\d+) (.*)$/);
    if (m && !/apt=/.test(m[2])) { bloco[i] = `a=fmtp:${m[1]} ${m[2]};${extra}`; comFmtp.add(m[1]); }
  }
  const saida = [...bloco];
  bloco.forEach((l) => {
    const m = l.match(/^a=rtpmap:(\d+) (VP8|VP9|AV1|H264)\//);
    if (m && !comFmtp.has(m[1])) saida.splice(saida.indexOf(l) + 1, 0, `a=fmtp:${m[1]} ${extra}`);
  });
  return [...linhas.slice(0, ini), ...saida, ...linhas.slice(fim)].join('\r\n');
}

// ---------- Utilidades ----------
const $ = (id) => document.getElementById(id);
const telas = ['tela-inicio', 'tela-host', 'tela-viewer'];
function mostrar(id) {
  telas.forEach((t) => ($(t).hidden = t !== id));
  document.body.classList.toggle('foco', id !== 'tela-inicio');
  document.body.classList.toggle('assistindo', id === 'tela-viewer');
  document.body.classList.toggle('transmitindo', id === 'tela-host');
  if (id !== 'tela-viewer') sairModos();
  if (id !== 'tela-inicio') window.scrollTo({ top: 0 });
}
function status(el, texto, tipo = '') { el.textContent = texto; el.title = texto; el.className = 'status ' + tipo; }
function novoCodigo() {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(b, (x) => ALFABETO[x % ALFABETO.length]).join('');
}
function limparCodigo(s) { return (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6); }
function formatarTempo(seg) {
  const f = (n) => String(n).padStart(2, '0');
  return (seg >= 3600 ? f(Math.floor(seg / 3600)) + ':' : '') + f(Math.floor(seg / 60) % 60) + ':' + f(seg % 60);
}
function criarPeer(id) { return new Peer(id, { config: { iceServers: iceServers() } }); }
function trocarIcone(btn, icone) { btn.querySelector('use').setAttribute('href', '#' + icone); }
async function copiar(texto) {
  try { await navigator.clipboard.writeText(texto); return true; } catch { return false; }
}

// ---------- Escolha de qualidade (tela inicial) ----------
function marcarSeg(idSeg, valor) {
  $(idSeg).querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(valor)));
}
function atualizarDica() {
  // só avisa quando a qualidade escolhida é pesada; sem a linha fixa de consumo
  // 720p a 60 fps (~4,1 Mbps) é o padrão e não deve alarmar; o aviso vale a partir de ~1080p a 30 fps
  const pesado = kbpsBase(escolha.res, escolha.fps) / 1000 > 4.5;
  const dica = $('dica-qualidade');
  dica.className = 'dica aviso';
  dica.hidden = !pesado;
  dica.textContent = 'Qualidade alta: use com poucas pessoas e boa internet.';
}
function salvarEscolha() {
  try { localStorage.setItem('escolha', JSON.stringify(escolha)); } catch {}
  atualizarDica();
}
function iniciarSeletores() {
  if (!RESOLUCOES[escolha.res]) escolha.res = 720;
  if (![15, 24, 30, 60].includes(escolha.fps)) escolha.fps = 30;
  marcarSeg('seg-res', escolha.res);
  marcarSeg('seg-fps', escolha.fps);
  marcarSeg('seg-audio', escolha.audioModo);
  atualizarDica();
  if (escolha.audioModo === 'aplicativos') mostrarAppsAudio(); // restores the apps panel and reconnects the assistant
  $('seg-res').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    escolha.res = Number(b.dataset.v); marcarSeg('seg-res', escolha.res); salvarEscolha();
  };
  $('seg-fps').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    escolha.fps = Number(b.dataset.v); marcarSeg('seg-fps', escolha.fps); salvarEscolha();
  };
  $('seg-audio').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    escolha.audioModo = b.dataset.v; escolha.audio = escolha.audioModo !== 'nenhum';
    marcarSeg('seg-audio', escolha.audioModo);
    salvarEscolha();
    mostrarAppsAudio();
    // o clique conta como gesto do usuário: pede ao Windows para abrir o assistente (sem janela)
    if (escolha.audioModo === 'aplicativos' && ehWindows && Assistente.estado !== 'conectado') Assistente.abrirPeloProtocolo();
  };
}

// ---------- Aplicativos no áudio (assistente opcional, só Windows) ----------

function sincronizarSelecaoApps() {
  Assistente.definirSelecao(escolha.appsSel, escolha.appsModo);
  marcarSeg('seg-apps-modo', escolha.appsModo);
  marcarSeg('seg-apps-modo-live', escolha.appsModo);
  renderizarApps();
}

// Liga/desliga a conexão com o assistente só quando o usuário escolhe "Escolher aplicativos".
function mostrarAppsAudio() {
  const usa = escolha.audioModo === 'aplicativos';
  $('apps-audio').hidden = !usa;
  if (usa) { Assistente.definirSelecao(escolha.appsSel, escolha.appsModo); Assistente.ligar(); }
  else if (!host) Assistente.desligar();
  marcarSeg('seg-apps-modo', escolha.appsModo);
  renderizarApps();
}

const ehWindows = /Windows/i.test(navigator.userAgent);
function textoStatusAssistente() {
  if (!ehWindows) return { t: 'O assistente de áudio funciona só no Windows. Neste sistema, use "Todo o áudio".', c: 'erro' };
  if (Assistente.estado === 'conectado') {
    const e = Assistente.estadoHelper;
    return e && e.erros && e.erros.length ? { t: 'Assistente conectado, mas o Windows recusou: ' + e.erros[0], c: 'erro' } : { t: 'Assistente de áudio conectado ✓', c: 'ok' };
  }
  if (Assistente.estado === 'procurando') return { t: Assistente.jaUsou ? 'Abrindo o assistente de áudio…' : 'Procurando o assistente de áudio neste computador…', c: '' };
  return { t: '', c: '' };
}

function atualizarListaApps(ul) {
  if (!ul._itens) ul._itens = new Map();
  const nomes = escolha.appsSel.map((x) => x.toLowerCase());
  const vistos = new Set();
  const lista = Assistente.apps.map((a) => ({ chave: a.exe.toLowerCase(), exe: a.exe, nome: a.nome, nivel: a.nivel, tocando: a.tocando, aberto: true }));
  // escolhidos que não estão abertos agora continuam aparecendo (para não "perder" a escolha)
  escolha.appsSel.forEach((x) => { if (!lista.some((a) => a.chave === x.toLowerCase())) lista.push({ chave: x.toLowerCase(), exe: x, nome: x, nivel: 0, tocando: false, aberto: false }); });
  lista.forEach((a) => {
    vistos.add(a.chave);
    let it = ul._itens.get(a.chave);
    if (!it) {
      const li = document.createElement('li');
      const lab = document.createElement('label');
      const cx = document.createElement('input'); cx.type = 'checkbox';
      const nome = document.createElement('span'); nome.className = 'nome';
      const vu = document.createElement('span'); vu.className = 'vu-app'; vu.innerHTML = '<i></i>';
      lab.append(cx, nome); li.append(lab, vu);
      cx.onchange = () => {
        const k = a.chave;
        if (escolha.appsModo === 'excluir') escolha.appsSel = cx.checked ? [a.exe] : [];
        else escolha.appsSel = cx.checked ? [...new Set([...escolha.appsSel, a.exe])] : escolha.appsSel.filter((x) => x.toLowerCase() !== k);
        salvarEscolha(); sincronizarSelecaoApps();
      };
      ul.append(li);
      it = { li, cx, nome, barra: vu.firstChild };
      ul._itens.set(a.chave, it);
    }
    it.cx.checked = nomes.includes(a.chave);
    const repetido = lista.filter((x) => x.nome === a.nome).length > 1; // vários apps com o mesmo nome: mostra o executável
    it.nome.textContent = a.nome + (repetido ? ' · ' + a.exe : '') + (a.aberto ? '' : ' (fechado)');
    it.li.classList.toggle('tocando', a.tocando);
    it.li.classList.toggle('fechado', !a.aberto);
    it.barra.style.width = Math.min(100, Math.round(a.nivel * 140)) + '%';
  });
  [...ul._itens.keys()].forEach((k) => { if (!vistos.has(k)) { ul._itens.get(k).li.remove(); ul._itens.delete(k); } });
  // mantém a ordem estável (só mexe no DOM se a ordem mudou, para não atrapalhar cliques)
  const esperados = lista.map((a) => ul._itens.get(a.chave).li);
  if (esperados.some((li, i) => ul.children[i] !== li)) esperados.forEach((li) => ul.append(li));
}

function renderizarApps() {
  const st = textoStatusAssistente();
  const conectado = Assistente.estado === 'conectado';
  ['apps-status', 'apps-status-live'].forEach((id) => { const el = $(id); if (el) { el.textContent = st.t; el.className = 'apps-status ' + st.c; } });
  if (conectado || !ehWindows) $('apps-baixar').hidden = true;
  else {
    // Já instalado: a página abre o assistente sozinha; só oferece reinstalar se passar de ~12 s sem abrir.
    // Primeira vez: mostra o instalador (é o único passo manual, uma vez só).
    const espera = Assistente.procurandoDesde ? Date.now() - Assistente.procurandoDesde : 0;
    const jaUsou = Assistente.jaUsou;
    const mostrar = !jaUsou || espera > 12000;
    $('apps-baixar').hidden = !mostrar;
    if (mostrar) {
      $('apps-baixar-txt').innerHTML = jaUsou
        ? 'Não foi possível abrir o assistente de áudio. Instale-o de novo (leva alguns segundos); depois a página volta a abri-lo sozinha.'
        : '<b>Primeira vez?</b> Para escolher aplicativos (por exemplo, <b>só o jogo</b>, ou <b>tudo menos o Discord</b>) o navegador precisa de um pequeno <b>assistente de áudio</b>. Você instala uma vez e, daí em diante, a página o abre sozinha.';
      $('apps-passos').hidden = jaUsou;
    }
  }
  $('apps-painel').hidden = !conectado;
  if (conectado) {
    atualizarListaApps($('apps-lista'));
    $('apps-dica').textContent = escolha.appsSel.length ? ''
      : escolha.appsModo === 'excluir' ? 'Marque o aplicativo que fica de fora do som (ex.: Discord). Todo o resto entra.'
      : 'Marque ao menos um aplicativo (ex.: seu jogo). Sem isso a transmissão segue sem áudio.';
  }
  if (host && host.audioOrigem === 'aplicativos') atualizarListaApps($('apps-lista-live'));
}
Assistente.aoMudar(renderizarApps);
setInterval(() => { if (!$('apps-audio').hidden && Assistente.estado !== 'conectado') renderizarApps(); }, 1000);

function mostrarAppsLive() {
  const ativo = !!host && host.audioOrigem === 'aplicativos';
  $('host-audio-apps').hidden = !ativo;
  if (ativo) { marcarSeg('seg-apps-modo-live', escolha.appsModo); renderizarApps(); }
}
$('seg-apps-modo').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  escolha.appsModo = b.dataset.v; if (escolha.appsModo === 'excluir') escolha.appsSel = escolha.appsSel.slice(0, 1);
  salvarEscolha(); sincronizarSelecaoApps();
};
$('seg-apps-modo-live').onclick = $('seg-apps-modo').onclick;

// ---------- Quem compartilha ----------
let host = null; // { peer, stream, viewers: Map<peerId, {conn, call, num}>, codigo, contador, timer }
let conteudo = 'motion'; // 'motion' (fluidez) | 'detail' (nitidez)

// Alvo da captura. Com muitos espectadores ou rede ruim, reduz aqui (uma vez) e não em cada envio (N vezes).
function alvoCaptura() {
  const [w, h] = RESOLUCOES[escolha.res];
  const p = host ? perfil(diretos()) : { escala: 1, fps: escolha.fps };
  return { largura: Math.round(w / p.escala), altura: Math.round(h / p.escala), fps: p.fps };
}
// Recording asks the browser for the screen's own resolution (up to 4K) and 60 fps. The live stream is then scaled down
// at the sender (aplicarEmSender), so viewers still get the chosen quality while the recording keeps full detail.
const gravandoNativo = (h = host) => !!h && (h.modo === 'gravacao' || !!h.gravacao);
function restricoesVideo(nativo = gravandoNativo()) {
  if (nativo) return { width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 60 } };
  const t = alvoCaptura();
  // No "max" on frameRate: a hard cap set at capture time can block raising the rate later (the sender already caps fps)
  return { width: { ideal: t.largura }, height: { ideal: t.altura }, frameRate: { ideal: t.fps } };
}
// Mostra um aviso no status da sala e volta ao texto anterior depois de alguns segundos.
function avisarTemporario(texto) {
  const st = $('host-status');
  const antes = { t: st.textContent, c: st.className };
  status(st, texto, 'erro');
  setTimeout(() => {
    if (st.textContent !== texto) return;
    st.textContent = antes.t; st.title = antes.t; st.className = antes.c;
  }, 6000);
}
async function aplicarCaptura(forcar) {
  if (!host) return;
  const t = alvoCaptura();
  const chave = gravandoNativo() ? 'nativo' : `${t.largura}x${t.altura}@${t.fps}`;
  if (!forcar && chave === host.capChave) return;
  host.capChave = chave;
  try { await host.stream.getVideoTracks()[0].applyConstraints(restricoesVideo()); }
  catch (e) { if (forcar) avisarTemporario('O navegador não aplicou a nova qualidade à captura (' + (e.name || 'erro') + '). A imagem enviada continua limitada pelos ajustes.'); }
  atualizarTagResolucao();
}

// Abre o seletor do navegador. Devolve null se o usuário cancelar.
async function capturarTela(nativo) {
  try {
    return await navigator.mediaDevices.getDisplayMedia({
      video: restricoesVideo(nativo),
      audio: escolha.audioModo === 'captura' ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
    });
  } catch (e) {
    if (e.name !== 'NotAllowedError') alert('Não foi possível capturar a tela: ' + e.message);
    return null;
  }
}

// Faixa de áudio muda: mantém sempre uma faixa de áudio na conexão, assim dá para
// trocar para uma fonte com som depois, sem renegociar com os espectadores.
// Contexto de áudio do host (faixa muda e medidor de nível), criado sob demanda.
function garantirCtx(h) {
  if (!h.ctx) h.ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (h.ctx.state === 'suspended') h.ctx.resume().catch(() => {});
  return h.ctx;
}
function faixaSilenciosa(h) {
  garantirCtx(h);
  return h.ctx.createMediaStreamDestination().stream.getAudioTracks()[0];
}

// Sala recuperável: se o navegador/PC fechar de repente (queda de energia, travamento), a página guarda o código
// por algumas horas e oferece "Retomar sala". Encerrar de propósito apaga na hora. Custo: uma gravação pequena por minuto.
const SALA_KEY = 'salaAtiva', SALA_VALIDADE = 6 * 3600 * 1000;
let retomarCodigo = '';
function salaSalva() {
  try {
    const s = JSON.parse(localStorage.getItem(SALA_KEY) || 'null');
    if (s && /^[A-Z0-9]{6}$/.test(s.codigo) && Date.now() - s.t < SALA_VALIDADE) return s;
    if (s) localStorage.removeItem(SALA_KEY);
  } catch {}
  return null;
}
function guardarSala(codigo) { try { localStorage.setItem(SALA_KEY, JSON.stringify({ codigo, t: Date.now() })); } catch {} }
function esquecerSala() { try { localStorage.removeItem(SALA_KEY); } catch {} }
function mostrarRetomar() {
  const s = salaSalva();
  $('retomar').hidden = !s;
  if (s) $('retomar-cod').textContent = s.codigo;
}

const AVISO_JANELA_STORAGE_KEY = 'avisoJanelaDispensa';
const AVISO_JANELA_DISPENSA_MS = 5 * 24 * 60 * 60 * 1000; // 5 dias em ms

function avisoJanelaDispensado() {
  try {
    const t = Number(localStorage.getItem(AVISO_JANELA_STORAGE_KEY) || '0');
    if (t && (Date.now() - t) < AVISO_JANELA_DISPENSA_MS) return true;
  } catch {}
  return false;
}

function dispensarAvisoJanela() {
  try {
    localStorage.setItem(AVISO_JANELA_STORAGE_KEY, Date.now().toString());
  } catch {}
  const av = $('aviso-janela');
  if (av) av.hidden = true;
}

function checarAvisoJanela(vt) {
  const aviso = $('aviso-janela');
  if (!aviso) return;
  if (avisoJanelaDispensado()) {
    aviso.hidden = true;
    return;
  }
  try {
    const s = vt && vt.getSettings ? vt.getSettings() : {};
    aviso.hidden = s.displaySurface !== 'window';
  } catch {
    aviso.hidden = true;
  }
}

// modo 'transmissao' (sala + espectadores) ou 'gravacao' (só grava no computador, sem sala)
async function iniciarHost(modo = 'transmissao') {
  const gravar = modo === 'gravacao';
  const [w, h] = RESOLUCOES[escolha.res];
  if (escolha.audioModo === 'aplicativos' && ehWindows && Assistente.estado !== 'conectado') Assistente.abrirPeloProtocolo();
  const capt = await capturarTela(gravar);
  if (!capt) return;

  // áudio: todo o áudio (da captura), aplicativos escolhidos (assistente) ou nenhum
  let faixaA = null, avisoAudio = '';
  if (escolha.audioModo === 'captura') faixaA = capt.getAudioTracks()[0] || null;
  else if (escolha.audioModo === 'aplicativos') {
    try { faixaA = await Assistente.iniciarCaptura(); }
    catch { avisoAudio = 'Assistente de áudio não encontrado: transmitindo sem áudio. Abra o assistente e use "Escolher aplicativos" de novo.'; }
  }

  document.body.classList.toggle('modo-gravacao', gravar);
  $('host-titulo').textContent = gravar ? 'Gravação' : 'Transmissão';
  $('host-live-txt').textContent = gravar ? 'GRAVANDO' : 'AO VIVO';
  $('btn-parar-txt').textContent = gravar ? 'Parar e salvar gravação' : 'Encerrar transmissão';
  mostrar('tela-host');
  const st = $('host-status');
  status(st, gravar ? 'Iniciando a gravação…' : 'Criando sala…');
  $('host-max').textContent = MAX_ESPECTADORES;
  $('host-qtd').textContent = '0';
  const vt = capt.getVideoTracks()[0];
  try { await vt.applyConstraints(restricoesVideo(gravar)); } catch {}
  vt.onended = pararHost; // botão "Parar compartilhamento" do navegador
  checarAvisoJanela(vt);

  // O stream enviado aos espectadores é estável: só as faixas dentro dele são trocadas.
  const stream = new MediaStream([vt]);
  host = { stream, viewers: new Map(), peer: null, codigo: '', contador: 0, timer: null, ctx: null, audioReal: false, audioLigado: true, nivel: 0, ruim: 0, bom: 0, travRuim: 0, travBom: 0, travando: false, monitor: null, sinal: null, repasse: escolha.repasse !== false, capChave: '', coPermitido: false, cos: new Map(), coOrdem: 0, modo };
  if (!gravar) {
    host.monitor = setInterval(monitorarRede, 2000);
    host.batida = setInterval(() => { if (host && host.codigo) guardarSala(host.codigo); }, 60000);
  }
  host.audioReal = !!faixaA;
  host.audioOrigem = faixaA ? escolha.audioModo : 'nenhum';
  host.avisoAudio = avisoAudio;
  stream.addTrack(faixaA || faixaSilenciosa(host));
  mostrarAppsLive();
  atualizarBotaoCo(); renderCo();
  iniciarVU();
  $('preview').srcObject = stream;
  sincronizarAjustesAoVivo();
  const t0 = Date.now();
  $('host-tempo').textContent = '00:00';
  host.timer = setInterval(() => {
    $('host-tempo').textContent = formatarTempo(Math.floor((Date.now() - t0) / 1000));
  }, 1000);
  atualizarBotaoGravar();
  const cfg = vt.getSettings();
  $('host-res').textContent = `${cfg.width || w}×${cfg.height || h} · ${Math.round(cfg.frameRate || escolha.fps)} fps`;
  $('btn-enviar').hidden = !navigator.share;
  aplicarConteudo();
  if (escolha.audioModo === 'captura' && !host.audioReal) {
    host.avisoAudio = 'Sem áudio: marque "compartilhar áudio" ao escolher a tela inteira ou uma aba.';
  }
  if (gravar) return iniciarModoGravacao(host);
  const fixo = retomarCodigo; retomarCodigo = '';
  abrirSala(host, 0, fixo);
}

// Modo gravação: a gravação começa assim que a captura é escolhida; não há sala nem espectadores.
async function iniciarModoGravacao(h) {
  await iniciarGravacao();
  if (host !== h || !h.gravacao) return;
  status($('host-status'), 'Gravando. Ao parar, o vídeo é salvo na pasta Downloads.' + (h.avisoAudio ? ' ⚠ ' + h.avisoAudio : ''), 'ok');
}

function abrirSala(h, tentativa, fixo) {
  const codigo = fixo || novoCodigo();
  const peer = criarPeer(PREFIXO_ID + codigo);
  h.peer = peer;

  peer.on('open', () => {
    if (host !== h) return peer.destroy();
    h.codigo = codigo;
    guardarSala(codigo);
    $('host-codigo').textContent = codigo;
    $('host-link').value = `${location.origin}${location.pathname}?sala=${codigo}`;
    status($('host-status'), 'Sala aberta. Envie o código ou o link.' + (h.avisoAudio ? ' ⚠ ' + h.avisoAudio : ''), 'ok');
    atualizarQualidade();
  });

  peer.on('connection', (conn) => aceitarEspectador(h, conn));
  peer.on('call', (call) => receberCo(h, call));
  // Se a conexão com o servidor de sinalização cair, tenta voltar até conseguir.
  // A imagem dos espectadores já conectados continua (é direta entre navegadores).
  const religar = () => {
    if (host !== h || peer.destroyed || h.sinal) return;
    status($('host-status'), 'Reconectando ao servidor da sala…', 'erro');
    h.sinal = setInterval(() => {
      if (host !== h || peer.destroyed) { clearInterval(h.sinal); h.sinal = null; return; }
      if (!peer.disconnected) {
        clearInterval(h.sinal); h.sinal = null;
        status($('host-status'), 'Sala aberta. Envie o código ou o link.', 'ok');
        return;
      }
      try { peer.reconnect(); } catch {}
    }, 3000);
    try { peer.reconnect(); } catch {}
  };
  peer.on('disconnected', religar);

  peer.on('error', (err) => {
    if (host !== h) return;
    if (err.type === 'unavailable-id') {
      // sala já existente (retomada ou servidor ainda segurando o código antigo): insiste no MESMO código por ~1 min
      const mesmo = fixo || h.codigo;
      if (mesmo && tentativa < 20) {
        peer.destroy();
        status($('host-status'), 'Recuperando a sala ' + mesmo + '…', 'erro');
        setTimeout(() => { if (host === h) abrirSala(h, tentativa + 1, mesmo); }, 3000);
        return;
      }
      if (!mesmo && tentativa < 5) { peer.destroy(); return abrirSala(h, tentativa + 1); }
      if (mesmo) { peer.destroy(); h.codigo = ''; status($('host-status'), 'Não foi possível recuperar o código anterior. Criando uma sala nova…', 'erro'); return abrirSala(h, 0, ''); }
    }
    if (err.type === 'peer-unavailable') return; // espectador sumiu antes da chamada
    if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) return religar();
    status($('host-status'), 'Erro de conexão com o servidor de sinalização (' + err.type + ').', 'erro');
  });
}

// ---- Transmissão conjunta: até 3 espectadores (aprovados pelo host) transmitem a própria tela junto, em tela dividida ----
// A imagem de cada convidado chega ao host e segue para a sala como uma chamada extra (metadata.co = id do convidado),
// pelos mesmos caminhos da imagem principal (direto ou por repasse). Cada espectador monta a grade de telas; o host não compõe nada.
// Só vídeo: o áudio do convidado voltaria a ser capturado por quem usa "todo o áudio" (eco).
const MAX_CO = 3; // convidados; com o host são até 4 telas
const TITULO_PAGINA = document.title;
const nomeDe = (v) => v.nome || 'Espectador ' + v.num;
function enviar(v, m) { try { v.conn.send(m); } catch {} }
const cheioCo = (h) => h.cos.size >= MAX_CO;
// Cada tela ocupa uma fração do player: quanto mais telas, menos bitrate cada uma precisa.
const kbpsCo = (h) => Math.max(150, Math.round(perfil(diretos(h)).kbps * [0.6, 0.6, 0.45, 0.35][Math.min(h.cos.size, 3)]));

function definirCoPermitido(on) {
  const h = host;
  if (!h) return;
  h.coPermitido = on;
  if (!on) {
    h.viewers.forEach((v) => { v.coPedido = false; });
    encerrarTodosCo(h);
  }
  h.viewers.forEach((v) => enviar(v, { tipo: 'co-permitido', ok: on }));
  atualizarBotaoCo();
  renderCo();
}

function pedirCo(h, v) {
  if (!h.coPermitido) return enviar(v, { tipo: 'co-recusado', motivo: 'desligado' });
  if (h.cos.has(v.conn.peer) || cheioCo(h)) return enviar(v, { tipo: 'co-recusado', motivo: 'ocupado' });
  const agora = Date.now();
  if (agora < (v.coBloqueio || 0)) return enviar(v, { tipo: 'co-recusado', motivo: 'espera' }); // evita enxurrada de pedidos
  v.coBloqueio = agora + 2000;
  v.coPedido = true;
  renderCo();
}

function aceitarCo(h, v) {
  if (!v.coPedido || cheioCo(h) || !h.coPermitido) return;
  v.coPedido = false;
  const co = { id: v.conn.peer, v, ordem: ++h.coOrdem, stream: null, call: null, t: null, el: null, preview: null, rotulo: null };
  criarElCo(h, co);
  // se a chamada dele não chegar logo, desiste e libera a vaga
  co.t = setTimeout(() => { if (!co.stream) encerrarCo(h, co); }, 20000);
  h.cos.set(co.id, co);
  // quem recebia a imagem por ele refaz a conexão e é encaixado em outro repassador (ou no host)
  v.filhos.forEach((id) => { const f = h.viewers.get(id); if (f) { f.relay = null; enviar(f, { tipo: 'refazer' }); } });
  v.filhos.clear();
  enviar(v, { tipo: 'co-aceito', ordem: co.ordem });
  // com as vagas esgotadas, quem estava na fila precisa pedir de novo depois
  if (cheioCo(h)) h.viewers.forEach((o) => { if (o.coPedido) { o.coPedido = false; enviar(o, { tipo: 'co-recusado', motivo: 'ocupado' }); } });
  renderCo();
}

function recusarCo(h, v) {
  v.coPedido = false;
  v.coBloqueio = Date.now() + 30000; // quem foi recusado espera um pouco antes de pedir de novo
  enviar(v, { tipo: 'co-recusado', motivo: 'recusado' });
  renderCo();
}

// Cartão de um convidado na tela do host: prévia da imagem dele e botão para parar.
function criarElCo(h, co) {
  const el = document.createElement('div'); el.className = 'co-ativo';
  const preview = document.createElement('video'); preview.muted = true; preview.autoplay = true; preview.playsInline = true;
  const linha = document.createElement('div'); linha.className = 'co-ativo-linha';
  const rotulo = document.createElement('span');
  const parar = document.createElement('button'); parar.className = 'btn peq perigo';
  parar.innerHTML = '<svg class="ic"><use href="#i-stop"/></svg>Parar';
  parar.onclick = () => encerrarCo(h, co);
  linha.append(rotulo, parar);
  el.append(preview, linha);
  Object.assign(co, { el, preview, rotulo });
}

// A chamada de um espectador aprovado, com a tela dele.
function receberCo(h, call) {
  const co = h.cos.get(call.peer);
  if (host !== h || !co || co.call || !call.metadata || !call.metadata.co) return call.close();
  co.call = call;
  call.answer(undefined, { sdpTransform: (sdp) => ajustarSdp(sdp, 1500) });
  call.on('stream', (stream) => {
    if (h.cos.get(co.id) !== co || co.stream === stream) return;
    clearTimeout(co.t);
    co.stream = stream;
    if (!document.hidden) co.preview.srcObject = stream;
    h.viewers.forEach((o) => { if (o !== co.v) { anunciarCo(o, co); ligarCo(h, o, co); } });
    atualizarQualidade();
    renderCo();
  });
  const caiu = () => encerrarCo(h, co);
  call.on('close', caiu); call.on('error', caiu);
}

function anunciarCo(v, co) { enviar(v, { tipo: 'co-ativo', id: co.id, nome: nomeDe(co.v), ordem: co.ordem }); }

// Entrega a tela de um convidado a um espectador: direto do host, ou pelo mesmo repassador que ele já usa.
// Cada tela de convidado ocupa só uma fração do player: resolução, fps e bitrate menores que os da principal poupam o PC de quem joga
// (o host recodifica cada tela para cada espectador direto). A altura de origem é medida em medirTelasCo.
function paramsCo(h, co) {
  const p = perfil(diretos(h));
  const grande = h.cos.size >= 3;
  return { kbps: kbpsCo(h), fps: Math.min(grande ? 20 : 24, p.fps), escala: Math.max(1, (co.altura || 720) / (grande ? 360 : 540)) * p.escala };
}

function ligarCo(h, v, co) {
  const pr = paramsCo(h, co);
  if (v.call) {
    const call = h.peer.call(v.conn.peer, co.stream, { metadata: { kbps: pr.kbps, co: co.id }, sdpTransform: (sdp) => ajustarSdp(sdp, pr.kbps) });
    v.coCalls.set(co.id, call);
    const largar = () => { if (v.coCalls.get(co.id) === call) v.coCalls.delete(co.id); };
    call.on('close', largar); call.on('error', largar);
    limitarEnvio(call, pr.kbps, { fps: pr.fps, escala: pr.escala });
  } else if (v.relay) {
    const r = h.viewers.get(v.relay);
    if (r) enviar(r, { tipo: 'repassar', para: v.conn.peer, kbps: pr.kbps, fps: pr.fps, fonte: 'co', id: co.id }); // já chega reduzida: o repassador só limita fps/bitrate
  }
}

// Mede a altura real da imagem que cada convidado envia (a captura dele pode vir maior que o pedido) e reaplica os limites se mudou.
async function medirTelasCo(h) {
  let mudou = false;
  await Promise.all([...h.cos.values()].map(async (co) => {
    const pc = co.call && co.call.peerConnection;
    if (!pc || pc.connectionState !== 'connected') return;
    try {
      const st = await pc.getStats();
      st.forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'video' && r.frameHeight && r.frameHeight !== co.altura) { co.altura = r.frameHeight; mudou = true; } });
    } catch {}
  }));
  if (mudou && host === h) atualizarQualidade();
}

function encerrarCo(h, co) {
  if (!co || h.cos.get(co.id) !== co) return;
  h.cos.delete(co.id);
  clearTimeout(co.t);
  h.viewers.forEach((v) => {
    const c = v.coCalls.get(co.id); v.coCalls.delete(co.id);
    try { c && c.close(); } catch {}
    enviar(v, { tipo: 'co-fim', id: co.id });
  });
  try { co.call && co.call.close(); } catch {}
  co.preview.srcObject = null;
  co.el.remove();
  if (host === h) { atualizarQualidade(); renderCo(); }
}
const encerrarTodosCo = (h) => [...h.cos.values()].forEach((co) => encerrarCo(h, co));

function atualizarBotaoCo() {
  const b = $('btn-co'), lig = !!host && host.coPermitido;
  b.querySelector('span').textContent = lig ? 'Transmissão conjunta: ligada' : 'Transmissão conjunta: desligada';
  b.classList.toggle('desligado', !lig);
}

function renderCo() {
  const h = host;
  if (!h) return;
  const ul = $('co-pedidos');
  ul.textContent = '';
  const pedidos = [...h.viewers.values()].filter((v) => v.coPedido);
  pedidos.forEach((v) => {
    const li = document.createElement('li');
    const nome = document.createElement('span'); nome.className = 'nome'; nome.textContent = nomeDe(v) + ' quer transmitir junto';
    const sim = document.createElement('button'); sim.className = 'btn peq primario'; sim.textContent = 'Aceitar';
    sim.onclick = () => aceitarCo(h, v);
    const nao = document.createElement('button'); nao.className = 'tirar'; nao.title = 'Recusar';
    nao.innerHTML = '<svg class="ic"><use href="#i-x"/></svg>';
    nao.onclick = () => recusarCo(h, v);
    li.append(nome, sim, nao);
    ul.append(li);
  });
  const caixa = $('co-ativos');
  const ativos = [...h.cos.values()];
  ativos.forEach((co) => {
    if (co.el.parentNode !== caixa) caixa.append(co.el);
    co.rotulo.textContent = nomeDe(co.v) + (co.stream ? ' · transmitindo junto' : ' · conectando…');
  });
  $('host-co').hidden = !h.coPermitido && !ativos.length;
  $('co-titulo').textContent = `Transmissão conjunta · ${ativos.length}/${MAX_CO}`;
  $('co-vazio').hidden = ativos.length > 0 || pedidos.length > 0;
  // quem joga nem sempre está olhando a página: o título avisa que há pedido esperando
  document.title = (pedidos.length ? `(${pedidos.length}) Pedido para transmitir junto · ` : '') + TITULO_PAGINA;
}

// Quantas conexões o host está de fato codificando (cada uma custa CPU/GPU, que o jogo também usa).
function diretos(h = host) {
  let n = 0;
  if (h) h.viewers.forEach((v) => { if (v.call) n++; });
  return n;
}
const maxDiretos = (h) => (h.repasse === false ? MAX_ESPECTADORES : MAX_DIRETOS);

// Espectador já recebendo a imagem direto do host e com vaga para repassar.
function escolherRepassador(h) {
  let melhor = null;
  h.viewers.forEach((v) => {
    if (!v.call || !v.pronto || v.filhos.size >= MAX_FILHOS || v.coPedido || h.cos.has(v.conn.peer)) return; // quem transmite junto já gasta CPU/GPU com a captura
    if (!melhor || v.filhos.size < melhor.filhos.size) melhor = v;
  });
  return melhor;
}

function removerEspectador(h, v) {
  if (v.removido) return;
  v.removido = true;
  if (h.viewers.get(v.conn.peer) === v) h.viewers.delete(v.conn.peer);
  try { v.call && v.call.close(); } catch {}
  v.coCalls.forEach((c) => { try { c.close(); } catch {} });
  v.coCalls.clear();
  encerrarCo(h, h.cos.get(v.conn.peer));
  v.coPedido = false;
  try { v.conn.close(); } catch {}
  // quem recebia por ele precisa de outra rota: refaz a conexão (e é encaixado de novo)
  v.filhos.forEach((id) => {
    const f = h.viewers.get(id);
    if (f) { f.relay = null; try { f.conn.send({ tipo: 'refazer' }); } catch {} }
  });
  if (v.relay) { const r = h.viewers.get(v.relay); if (r) r.filhos.delete(v.conn.peer); }
  if (host === h) { atualizarQualidade(); renderCo(); }
}

function ligarDireto(h, v) {
  const kbps = perfil(diretos(h) + 1).kbps;
  const call = h.peer.call(v.conn.peer, h.stream, { metadata: { kbps }, sdpTransform: (sdp) => ajustarSdp(sdp, kbps) });
  v.call = call;
  call.on('close', () => removerEspectador(h, v));
  call.on('error', () => removerEspectador(h, v));
  esperarConexao(call, v);
}

function ligarPorRepasse(h, v, r) {
  v.relay = r.conn.peer;
  r.filhos.add(v.conn.peer);
  try {
    r.conn.send({ tipo: 'repassar', para: v.conn.peer, kbps: perfil(1).kbps });
    v.conn.send({ tipo: 'via-relay' });
  } catch {}
}

function aceitarEspectador(h, conn) {
  conn.on('open', () => {
    if (host !== h) return conn.close();
    // mesmo espectador reconectando: derruba a conexão antiga para não ocupar uma vaga à toa
    const cid = conn.metadata && conn.metadata.cid;
    if (cid) [...h.viewers.values()].filter((a) => a.cid === cid).forEach((a) => removerEspectador(h, a));
    if (h.viewers.size >= MAX_ESPECTADORES) {
      conn.send({ tipo: 'cheio' });
      setTimeout(() => conn.close(), 300);
      return;
    }
    const v = { conn, nome: limparNome(conn.metadata && conn.metadata.nome), call: null, num: ++h.contador, cid, relay: null, filhos: new Set(), pronto: false, removido: false, coCalls: new Map(), coPedido: false };
    h.viewers.set(conn.peer, v);
    conn.on('close', () => removerEspectador(h, v));
    conn.on('error', () => removerEspectador(h, v));
    conn.on('data', (m) => {
      if (!m || host !== h) return;
      if (m.tipo === 'nome') { v.nome = limparNome(m.nome); renderLista(); renderCo(); }
      else if (m.tipo === 'co-pedir') pedirCo(h, v);
      else if (m.tipo === 'co-cancelar') { v.coPedido = false; renderCo(); }
      else if (m.tipo === 'co-parou') encerrarCo(h, h.cos.get(v.conn.peer));
      else if (m.tipo === 'travando') v.travando = !!m.on;
    });

    // até MAX_DIRETOS o host envia direto; acima disso, outro espectador repassa (poupa o PC de quem joga)
    const r = diretos(h) >= maxDiretos(h) ? escolherRepassador(h) : null;
    if (r) ligarPorRepasse(h, v, r); else ligarDireto(h, v);
    if (h.coPermitido) enviar(v, { tipo: 'co-permitido', ok: true });
    h.cos.forEach((co) => { if (co.stream && co.v !== v) { anunciarCo(v, co); ligarCo(h, v, co); } });
    atualizarQualidade();
  });
}

// O peerConnection só existe/conecta depois de um instante: espera e aplica os limites.
function esperarConexao(call, v, tentativas = 0) {
  const pc = call.peerConnection;
  if (!pc) {
    if (tentativas < 50) setTimeout(() => esperarConexao(call, v, tentativas + 1), 200);
    return;
  }
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'connected') { v.pronto = true; aplicarEmSender(call); }
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') { try { call.close(); } catch {} }
  });
  if (pc.connectionState === 'connected') { v.pronto = true; aplicarEmSender(call); }
}

function aplicarEmSender(call) {
  if (!host) return;
  const p = perfil(diretos());
  const pc = call.peerConnection;
  if (!pc) return;
  const altura = (host.stream.getVideoTracks()[0].getSettings().height) || RESOLUCOES[escolha.res][1];
  const escalaBase = Math.max(1, altura / alvoCaptura().altura); // normalmente 1: a captura já está no tamanho alvo
  // só reaplica quando algo mudou (esta função roda a cada atualização de qualidade)
  const chave = `${p.kbps}|${p.fps}|${escalaBase.toFixed(3)}|${conteudo}|${escolha.auto === false}`;
  if (call._envio === chave) return;
  call._envio = chave;
  pc.getSenders().forEach((s) => {
    if (!s.track || s.track.kind !== 'video') return;
    const params = s.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = p.kbps * 1000;
    params.encodings[0].maxFramerate = p.fps;
    params.encodings[0].scaleResolutionDownBy = escalaBase;
    // Auto adjust off: ask the browser not to trade resolution/fps by itself; if 'disabled' is unsupported, keep the resolution.
    const manual = escolha.auto === false;
    params.degradationPreference = manual ? 'disabled' : conteudo === 'detail' ? 'maintain-resolution' : 'maintain-framerate';
    s.setParameters(params).catch(() => {
      if (!manual) { call._envio = ''; return; }
      params.degradationPreference = 'maintain-resolution';
      s.setParameters(params).catch(() => { call._envio = ''; });
    });
  });
}

// ---- Adaptação automática à rede de quem transmite ----
async function medirEspectador(call) {
  const pc = call.peerConnection;
  if (!pc || pc.connectionState !== 'connected') return null;
  let perda = 0, rtt = 0, disp = 0, enc = null;
  try {
    const st = await pc.getStats();
    const codecs = {};
    st.forEach((r) => { if (r.type === 'codec') codecs[r.id] = r.mimeType; });
    st.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') {
        enc = { codec: codecs[r.codecId], impl: r.encoderImplementation, he: r.powerEfficientEncoder, limite: r.qualityLimitationReason, frames: r.framesEncoded, tempo: r.totalEncodeTime };
      }
      if (r.type === 'remote-inbound-rtp' && r.kind === 'video') { perda = r.fractionLost || 0; rtt = r.roundTripTime || 0; }
      else if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded') && r.availableOutgoingBitrate) disp = Math.max(disp, r.availableOutgoingBitrate);
    });
  } catch { return null; }
  return { perda, rtt, disp, enc };
}

function mostrarRede(estado) {
  const el = $('host-rede');
  if (!el) return;
  const n = host ? host.nivel : 0;
  el.className = 'tag tag-rede' + (n > 0 ? ' ruim' : '');
  el.textContent = escolha.auto === false ? 'Ajuste automático desligado'
    : n === 0 ? 'Rede estável' : `Rede instável · qualidade reduzida (${n}/${NIVEIS.length - 1})`;
}

// Detects a struggling broadcast (weak network, CPU-limited encoder or a viewer reporting frozen video) with some hysteresis.
// The notice only appears while the automatic adjustment is off: when it is on, quality is already reduced by itself.
function avaliarTravamento(h, ruimRede) {
  const relatado = [...h.viewers.values()].some((v) => v.travando);
  if (ruimRede || relatado) { h.travBom = 0; h.travRuim++; } else { h.travRuim = 0; h.travBom++; }
  if (h.travRuim >= 2) h.travando = true; // ~4 s in a row
  else if (h.travBom >= 3) h.travando = false; // ~6 s recovered
  mostrarAvisoTravando();
}

function mostrarAvisoTravando() {
  const sugerir = !!host && host.travando && escolha.auto === false;
  const aviso = $('aviso-travando');
  if (aviso) aviso.hidden = !sugerir;
  $('btn-auto').classList.toggle('chamando', sugerir);
}

async function monitorarRede() {
  const h = host;
  if (!h) return;
  const auto = escolha.auto !== false;
  if (!auto && h.nivel) { h.nivel = 0; atualizarQualidade(); } // no automatic reduction: the chosen resolution and fps are sent as is
  if (auto && h.cos.size) medirTelasCo(h);
  const principais = [...h.viewers.values()].filter((v) => v.call);
  const extras = [...h.viewers.values()].flatMap((v) => [...v.coCalls.values()]);
  // nas chamadas extras vale perda, atraso e CPU; a banda estimada delas é pequena de propósito e não conta
  const brutas = await Promise.all([
    ...principais.map((v) => medirEspectador(v.call)),
    ...extras.map((c) => medirEspectador(c).then((m) => m && { ...m, disp: 0 })),
  ]);
  const medidas = brutas.filter(Boolean);
  if (host !== h) return;
  if (!medidas.length) { avaliarTravamento(h, false); mostrarRede(); return; }

  const perda = Math.max(...medidas.map((m) => m.perda));
  const rtt = Math.max(...medidas.map((m) => m.rtt));
  const disps = medidas.map((m) => m.disp).filter(Boolean);
  const disp = disps.length ? Math.min(...disps) : 0;
  const alvo = perfil(diretos(h)).kbps * 1000;
  const cpuLimitada = medidas.some((m) => m.enc && m.enc.limite === 'cpu'); // o codificador não dá conta: alivia

  const ruim = perda > 0.05 || rtt > 0.8 || (disp > 0 && disp < alvo * 0.7) || cpuLimitada;
  const bom = perda < 0.015 && rtt < 0.4 && (!disp || disp > alvo * 1.3) && !cpuLimitada;

  avaliarTravamento(h, ruim);
  if (!auto) { mostrarRede(); return; }

  if (ruim) {
    h.bom = 0; h.ruim++;
    if (h.ruim >= 2 && h.nivel < NIVEIS.length - 1) { h.nivel++; h.ruim = 0; atualizarQualidade(); }
  } else if (bom) {
    h.ruim = 0; h.bom++;
    if (h.bom >= 8 && h.nivel > 0) { h.nivel--; h.bom = 0; atualizarQualidade(); } // sobe um nível após ~16 s estável
  } else {
    h.ruim = Math.max(0, h.ruim - 1); h.bom = 0;
  }
  mostrarRede();
}

function atualizarQualidade() {
  if (!host) return;
  const n = host.viewers.size, d = diretos();
  const p = perfil(d);
  $('host-qtd').textContent = n;
  $('host-qualidade').textContent = p.curto;
  $('host-qualidade').title = p.rotulo;
  let upKbps = p.kbps * d; // só o que o host realmente envia (os demais recebem repassado)
  host.viewers.forEach((v) => v.coCalls.forEach((c, id) => { // telas dos convidados, se houver
    const co = host.cos.get(id);
    if (!co) return;
    const pr = paramsCo(host, co);
    upKbps += pr.kbps;
    limitarEnvio(c, pr.kbps, { fps: pr.fps, escala: pr.escala });
  }));
  const up = upKbps / 1000;
  $('host-upload').textContent = up.toFixed(1).replace('.', ',') + ' Mbps';
  $('host-upload').title = d + (d === 1 ? ' envio direto' : ' envios diretos') + (n > d ? ' · ' + (n - d) + ' por repasse' : '');
  aplicarCaptura();
  host.viewers.forEach((v) => v.call && aplicarEmSender(v.call));
  mostrarRede();
  renderLista();
}

// ---- Ajustes durante a transmissão ----
function atualizarTagResolucao() {
  if (!host) return;
  const cfg = host.stream.getVideoTracks()[0].getSettings();
  const [w, h] = RESOLUCOES[escolha.res];
  $('host-res').textContent = `${cfg.width || w}×${cfg.height || h} · ${Math.round(cfg.frameRate || escolha.fps)} fps`;
}

function sincronizarAjustesAoVivo() {
  marcarSeg('live-res', escolha.res);
  marcarSeg('live-fps', escolha.fps);
  marcarSeg('seg-res', escolha.res);
  marcarSeg('seg-fps', escolha.fps);
  atualizarTagResolucao();
  atualizarBotaoAudio();
}

// Muda resolução e fps da captura em andamento e reaplica os limites de envio.
async function aplicarQualidadeAoVivo() {
  salvarEscolha();
  sincronizarAjustesAoVivo();
  if (!host) return;
  host.nivel = 0; host.ruim = 0; host.bom = 0;
  await aplicarCaptura(true);
  atualizarQualidade();
}

function atualizarBotaoAudio() {
  const b = $('btn-audio-host');
  const ligado = host && host.audioReal && host.audioLigado;
  b.disabled = !host || !host.audioReal;
  trocarIcone(b, ligado ? 'i-volume' : 'i-mute');
  b.querySelector('span').textContent = !host || !host.audioReal ? 'Sem áudio' : ligado ? 'Áudio ligado' : 'Áudio desligado';
  b.classList.toggle('desligado', !!host && host.audioReal && !host.audioLigado);
}

// Escolhe outra tela, janela ou aba e a coloca no lugar da atual, na mesma conexão.
async function trocarFonte() {
  if (!host) return;
  const h = host;
  const btn = $('btn-trocar');
  let gravacao = null;
  btn.disabled = true;
  try {
    const capt = await capturarTela(gravandoNativo(h)); // o navegador abre o seletor outra vez
    if (!capt || host !== h) { if (capt) capt.getTracks().forEach((t) => t.stop()); return; }

    const novoV = capt.getVideoTracks()[0];
    try { await novoV.applyConstraints(restricoesVideo()); } catch {}
    novoV.onended = pararHost;
    if ('contentHint' in novoV) novoV.contentHint = conteudo;
    checarAvisoJanela(novoV);

    gravacao = h.gravacao;
    if (gravacao) await fecharParteGravacao(gravacao); // the swap below changes the stream's tracks; recording resumes as a new part
    const velhoV = h.stream.getVideoTracks()[0];
    const velhoA = h.stream.getAudioTracks()[0];
    // Áudio de aplicativos (ou "nenhum") não depende da captura de tela: continua o mesmo.
    // Todo o áudio (captura): usa o da nova fonte, ou a faixa muda se ela não tiver som.
    let novoA = velhoA;
    if (h.audioOrigem === 'captura') {
      const audioCapt = capt.getAudioTracks()[0];
      novoA = audioCapt || faixaSilenciosa(h);
      h.audioReal = !!audioCapt;
      h.audioLigado = true;
    }

    // troca dentro do stream (prévia local e espectadores que entrarem depois)
    velhoV.onended = null;
    h.stream.removeTrack(velhoV); h.stream.addTrack(novoV);
    if (novoA !== velhoA) { h.stream.removeTrack(velhoA); h.stream.addTrack(novoA); }

    // troca na conexão de quem já está assistindo, sem renegociar
    const trocas = [];
    h.viewers.forEach((v) => {
      const pc = v.call && v.call.peerConnection;
      if (!pc) return;
      pc.getSenders().forEach((s) => {
        if (!s.track) return;
        if (s.track === velhoV) trocas.push(s.replaceTrack(novoV));
        else if (novoA !== velhoA && s.track === velhoA) trocas.push(s.replaceTrack(novoA));
      });
    });
    await Promise.allSettled(trocas);

    velhoV.stop(); if (novoA !== velhoA) velhoA.stop();
    $('preview').srcObject = h.stream;
    sincronizarAjustesAoVivo();
    atualizarQualidade();
    iniciarVU();
    status($('host-status'), 'Tela trocada. A transmissão continua.', 'ok');
    if (h.audioOrigem === 'captura' && !h.audioReal) status($('host-status'), 'Tela trocada, mas a nova fonte está sem áudio.', 'ok');
  } finally {
    btn.disabled = false;
    // reopens the recording on the new tracks (only if it was open here and is still wanted)
    if (gravacao && host === h && h.gravacao === gravacao && !gravacao.atual) {
      try { await abrirParteGravacao(h); } catch { pararGravacao(h); avisarTemporario('A gravação parou ao trocar de tela.'); }
    }
  }
}

// ---- Medidor do áudio que está sendo enviado (mostra na hora se há som ou não) ----
let vuTimer = null, vuNodes = null;
function iniciarVU() {
  clearInterval(vuTimer);
  if (vuNodes) { try { vuNodes.src.disconnect(); } catch {} vuNodes = null; }
  const barra = $('vu').firstElementChild;
  barra.style.width = '0%';
  if (!host) return;
  const h = host;
  if (!h.audioReal) return;
  const ctx = garantirCtx(h);
  const src = ctx.createMediaStreamSource(new MediaStream([h.stream.getAudioTracks()[0]]));
  const an = ctx.createAnalyser(); an.fftSize = 2048; // janela de ~43 ms: não perde os picos entre uma leitura e outra
  // A muted (gain 0) path to the destination keeps the browser pulling samples through the analyser; nothing is audible.
  const mudo = ctx.createGain(); mudo.gain.value = 0;
  src.connect(an); an.connect(mudo); mudo.connect(ctx.destination);
  vuNodes = { src, an };
  h.silencioDesde = Date.now();
  const buf = new Float32Array(an.fftSize);
  let atual = 0;
  vuTimer = setInterval(() => {
    if (host !== h) return clearInterval(vuTimer);
    if (document.hidden) return;
    if (ctx.state !== 'running') { ctx.resume().catch(() => {}); return; } // a suspended context reads as silence
    an.getFloatTimeDomainData(buf);
    let pico = 0;
    for (let i = 0; i < buf.length; i++) pico = Math.max(pico, Math.abs(buf[i]));
    // escala em decibéis (como os medidores de verdade): -50 dB = vazio, -3 dB = cheio; sobe na hora, desce suave
    const db = pico > 0.0003 ? 20 * Math.log10(pico) : -100;
    const alvo = h.audioLigado ? Math.max(0, Math.min(100, ((db + 50) / 47) * 100)) : 0;
    atual = alvo > atual ? alvo : atual * 0.82 + alvo * 0.18;
    barra.style.width = atual.toFixed(0) + '%';
  }, 70);
}

function renderLista() {
  const ul = $('host-lista');
  ul.textContent = '';
  host.viewers.forEach((v) => {
    const li = document.createElement('li');
    const av = document.createElement('span'); av.className = 'avatar'; av.textContent = v.num;
    const nome = document.createElement('span'); nome.className = 'nome';
    const via = v.relay && host.viewers.get(v.relay);
    nome.textContent = (v.nome || 'Espectador ' + v.num) + (via ? ' · via ' + via.num : v.filhos.size ? ' · repassa para ' + v.filhos.size : '');
    const on = document.createElement('i'); on.className = 'on';
    const x = document.createElement('button'); x.className = 'tirar'; x.title = 'Remover da sala';
    x.innerHTML = '<svg class="ic"><use href="#i-x"/></svg>';
    x.onclick = () => {
      try { v.conn.send({ tipo: 'fim' }); } catch {}
      setTimeout(() => { if (host) removerEspectador(host, v); }, 200);
    };
    li.append(av, nome, on, x);
    ul.append(li);
  });
}

function aplicarConteudo() {
  if (!host) return;
  const vt = host.stream.getVideoTracks()[0];
  if (vt && 'contentHint' in vt) vt.contentHint = conteudo;
  atualizarQualidade();
}

// ---- Gravação local ----
// Grava o mesmo stream enviado aos espectadores. Prefere MP4 (H.264 + AAC): toca em qualquer lugar e sobe para YouTube/WhatsApp sem conversão.
// Durante a gravação os dados vão para o armazenamento privado em disco (OPFS), não para a RAM; ao parar, o arquivo é baixado.
const FORMATOS_GRAVACAO = [
  ['video/mp4;codecs=avc1.640034,mp4a.40.2', 'mp4'], // High profile, level 5.2 (covers 4K60)
  ['video/mp4;codecs=avc1.640032,mp4a.40.2', 'mp4'],
  ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'mp4'],
  ['video/mp4;codecs=avc1,mp4a.40.2', 'mp4'],
  ['video/mp4', 'mp4'],
  ['video/webm;codecs=vp9,opus', 'webm'],
  ['video/webm;codecs=vp8,opus', 'webm'],
  ['video/webm', 'webm'],
];
function formatosGravacao() {
  return window.MediaRecorder ? FORMATOS_GRAVACAO.filter(([m]) => MediaRecorder.isTypeSupported(m)) : [];
}
function carimbo(t) {
  const d = new Date(t), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Destino dos pedaços gravados: arquivo no OPFS (não ocupa RAM) ou, sem suporte, blobs em memória.
async function abrirSaidaGravacao(nome, mime) {
  try {
    const dir = await navigator.storage.getDirectory();
    const fh = await dir.getFileHandle(nome, { create: true });
    const w = await fh.createWritable();
    return {
      escrever: (b) => w.write(b),
      fechar: async () => { await w.close(); return { arquivo: await fh.getFile(), limpar: () => dir.removeEntry(nome).catch(() => {}) }; },
    };
  } catch {}
  const blobs = [];
  return {
    escrever: async (b) => { blobs.push(b); },
    fechar: async () => ({ arquivo: new Blob(blobs, { type: mime }), limpar: () => {} }),
  };
}

// Arquivos do OPFS que sobraram (aba fechada no meio do download) são apagados depois de 1 hora.
(async () => {
  try {
    const dir = await navigator.storage.getDirectory();
    for await (const [nome, h] of dir.entries()) {
      if (h.kind === 'file' && nome.startsWith('gravacao-') && Date.now() - (await h.getFile()).lastModified > 3600000) await dir.removeEntry(nome).catch(() => {});
    }
  } catch {}
})();

// MediaRecorder writes a stream without index/duration: players cannot seek. Remuxing (no re-encoding, so no quality loss)
// rewrites the container with a proper index. If anything fails, the original file is delivered as is.
let gravacoesPendentes = 0;
window.addEventListener('beforeunload', (e) => { if (gravacoesPendentes) { e.preventDefault(); e.returnValue = ''; } });

async function tornarBuscavel(arquivo, nome, ext, mime) {
  try {
    const mb = await import('./vendor/mediabunny.min.mjs');
    const input = new mb.Input({ source: new mb.BlobSource(arquivo), formats: [mb.MP4, mb.WEBM, mb.MATROSKA] });
    const format = ext === 'mp4' ? new mb.Mp4OutputFormat({ fastStart: false }) : new mb.WebMOutputFormat();
    let alvo, concluir;
    try {
      const dir = await navigator.storage.getDirectory();
      const tmp = 'gravacao-final-' + nome;
      const fh = await dir.getFileHandle(tmp, { create: true });
      const w = await fh.createWritable();
      alvo = new mb.StreamTarget(w);
      concluir = async () => { try { await w.close(); } catch {} return { arquivo: await fh.getFile(), limpar: () => dir.removeEntry(tmp).catch(() => {}) }; };
    } catch {
      alvo = new mb.BufferTarget();
      concluir = async () => ({ arquivo: new Blob([alvo.buffer], { type: mime }), limpar: () => {} });
    }
    const output = new mb.Output({ format, target: alvo });
    const conv = await mb.Conversion.init({ input, output });
    if (!conv.isValid) throw new Error('conversão inválida');
    await conv.execute();
    const pronto = await concluir();
    if (!pronto.arquivo.size) throw new Error('arquivo vazio');
    return pronto;
  } catch (e) {
    console.warn('Não foi possível indexar a gravação; entregando o arquivo original.', e);
    return null;
  }
}

function baixarGravacao(arquivo, nome, limpar) {
  const url = URL.createObjectURL(arquivo);
  const a = document.createElement('a');
  a.href = url; a.download = nome;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => { URL.revokeObjectURL(url); limpar(); }, 300000); // keeps the file readable while the browser copies it
}

// The recorder serves two owners: the host (its capture) and the viewer (the stream it receives). Messages go to each one's status line.
function avisarGravacao(h, msg, tipo) {
  if (h === host) status($('host-status'), msg, tipo);
  else if (h === viewer) status($('viewer-status'), msg, tipo);
}

// Uma "parte" é um arquivo. Trocar a fonte altera as faixas do stream, o que encerra o MediaRecorder: cada troca abre uma parte nova.
// Se o formato falhar sem gravar nada (ex.: o encoder de H.264 recusa a captura), tenta o próximo formato da lista.
async function abrirParteGravacao(h) {
  const g = h.gravacao;
  const [mime, ext] = g.formatos[g.i];
  g.parte++;
  const nome = `gravacao-${carimbo(g.t0)}${g.parte > 1 ? '-parte' + g.parte : ''}.${ext}`;
  const saida = await abrirSaidaGravacao(nome, mime);
  // Near-lossless look: ~0.25 bit/pixel of the real capture (1080p60 ≈ 31 Mbps, 1440p60 ≈ 55 Mbps; capped at 60 Mbps).
  // The browser's real-time encoder needs far more bitrate than x264 for the same sharpness.
  // A viewer records what it received (already compressed by the broadcast), so a lower rate is enough.
  const noViewer = h.modo === 'viewer';
  const cfg = h.stream.getVideoTracks()[0].getSettings();
  const kbps = Math.min(noViewer ? 30000 : 60000, Math.max(noViewer ? 4000 : 12000, Math.round(((cfg.width || 1920) * (cfg.height || 1080) * Math.max(cfg.frameRate || 60, 30) * (noViewer ? 0.12 : 0.25)) / 1000)));
  const rec = new MediaRecorder(h.stream, { mimeType: mime, videoBitsPerSecond: kbps * 1000, audioBitsPerSecond: 192000 });
  const atual = { rec, bytes: 0, pedido: false, erro: '', t: Date.now() };
  let fila = Promise.resolve();
  rec.ondataavailable = (e) => {
    if (!e.data.size) return;
    atual.bytes += e.data.size;
    fila = fila.then(() => saida.escrever(e.data)).catch(() => {});
  };
  rec.onerror = (e) => {
    const er = e.error || {};
    atual.erro = `${er.name || 'erro'}${er.message ? ': ' + er.message : ''}`;
    console.warn('MediaRecorder', mime, atual.erro);
    if (rec.state !== 'inactive') rec.stop();
  };
  atual.concluido = new Promise((resolve) => {
    rec.onstop = async () => {
      try {
        await fila;
        const original = await saida.fechar();
        if (atual.bytes) {
          gravacoesPendentes++;
          try {
            avisarGravacao(h, 'Finalizando o arquivo da gravação…', 'ok');
            const final = await tornarBuscavel(original.arquivo, nome, ext, mime);
            if (final) original.limpar();
            const { arquivo, limpar } = final || original;
            baixarGravacao(arquivo, nome, limpar);
          } finally { gravacoesPendentes--; }
          avisarGravacao(h, 'Gravação salva: ' + nome, 'ok');
          // the recorder stopped by itself with data saved (stream swapped, host ended...): the viewer continues on the next stream
          if (!atual.pedido && h.gravacao === g && g.atual === atual) {
            g.atual = null;
            if (h.modo !== 'viewer') pararGravacao(h);
            else if (h.stream && h.stream.active) {
              if (Date.now() - atual.t > 2000) await abrirParteGravacao(h);
              else falharGravacao(h, atual.erro || 'a gravação parou sozinha');
            }
          }
        } else {
          const { limpar } = original;
          limpar(); // never offers an empty file
          if (!atual.pedido && h.gravacao === g) {
            g.parte--;
            if (g.i + 1 < g.formatos.length) { g.i++; await abrirParteGravacao(h); }
            else falharGravacao(h, atual.erro || 'o navegador parou sem gravar nada');
          }
        }
      } catch { avisarGravacao(h, 'Não foi possível salvar a gravação.', 'erro'); }
      resolve();
    };
  });
  g.atual = atual;
  rec.start(1000);
}

function fecharParteGravacao(g) {
  const a = g.atual;
  g.atual = null;
  if (!a) return Promise.resolve();
  a.pedido = true;
  if (a.rec.state !== 'inactive') a.rec.stop();
  return a.concluido;
}

// In recording mode the message stays on screen (there is nothing else to do there); otherwise it is a temporary notice.
function falharGravacao(h, motivo) {
  pararGravacao(h);
  const msg = 'A gravação falhou (' + motivo + ').';
  if (h.modo === 'gravacao' || h.modo === 'viewer') avisarGravacao(h, msg, 'erro'); else avisarTemporario(msg);
}

async function iniciarGravacao(h = host) {
  const formatos = formatosGravacao();
  if (!h || h.gravacao || !formatos.length || !h.stream) return;
  const g = h.gravacao = { formatos, i: 0, parte: 0, atual: null, t0: Date.now(), timer: setInterval(atualizarBotaoGravar, 1000) };
  try {
    if (h === host && h.modo !== 'gravacao') { // during a broadcast, switch the capture to native size before the encoder starts (a size change mid-file breaks MP4)
      await aplicarCaptura(true);
      atualizarQualidade();
      await new Promise((r) => setTimeout(r, 400));
    }
    if (h.gravacao === g) await abrirParteGravacao(h);
  } catch { if (h.gravacao === g) falharGravacao(h, 'não foi possível iniciar'); }
  atualizarBotaoGravar();
}

async function pararGravacao(h) {
  const g = h.gravacao;
  if (!g) return;
  h.gravacao = null;
  clearInterval(g.timer);
  atualizarBotaoGravar();
  await fecharParteGravacao(g);
  if (host === h && h.modo !== 'gravacao') { await aplicarCaptura(true); atualizarQualidade(); } // back to the broadcast's own size
}

function atualizarBotaoGravar() {
  const b = $('btn-gravar'), g = host && host.gravacao;
  if (g) {
    $('rec-tempo').textContent = formatarTempo(Math.floor((Date.now() - g.t0) / 1000));
    $('rec-formato').textContent = g.formatos[g.i][1].toUpperCase();
  }
  const ok = formatosGravacao().length > 0;
  b.disabled = !host || !ok;
  b.classList.toggle('gravando', !!g);
  trocarIcone(b, g ? 'i-stop' : 'i-rec');
  b.querySelector('span').textContent = !ok ? 'Gravação indisponível' : g ? `Gravando ${formatarTempo(Math.floor((Date.now() - g.t0) / 1000))} · parar` : 'Gravar';
  atualizarBotaoGravarViewer();
}

function atualizarBotaoGravarViewer() {
  const b = $('btn-gravar-viewer'), g = viewer && viewer.gravacao;
  const ok = formatosGravacao().length > 0;
  b.disabled = !ok || !viewer || (!g && !viewer.stream);
  b.classList.toggle('gravando', !!g);
  trocarIcone(b, g ? 'i-stop' : 'i-rec');
  b.querySelector('span').textContent = !ok ? 'Gravação indisponível' : g ? `Gravando ${formatarTempo(Math.floor((Date.now() - g.t0) / 1000))} · parar` : 'Gravar';
}

function pararHost() {
  if (!host) return;
  const h = host;
  pararGravacao(h); // calls recorder.stop() before the tracks end, so the last chunk is kept
  host = null;
  atualizarBotaoGravar();
  clearInterval(h.timer);
  clearInterval(h.monitor);
  clearInterval(h.sinal);
  clearInterval(h.batida);
  if (h.modo !== 'gravacao') esquecerSala(); // encerrou de propósito: não oferece retomar
  clearInterval(vuTimer); vuNodes = null;
  Assistente.pararCaptura();
  $('host-audio-apps').hidden = true;
  $('host-lista').textContent = '';
  h.cos.forEach((co) => clearTimeout(co.t));
  h.cos.clear();
  $('co-ativos').textContent = '';
  $('host-co').hidden = true;
  document.title = TITULO_PAGINA;
  h.viewers.forEach((v) => { try { v.conn.send({ tipo: 'fim' }); } catch {} });
  setTimeout(() => { try { h.peer.destroy(); } catch {} }, 300);
  h.stream.getTracks().forEach((t) => t.stop());
  if (h.ctx) h.ctx.close().catch(() => {});
  $('preview').srcObject = null;
  if ($('aviso-janela')) $('aviso-janela').hidden = true;
  mostrarAvisoTravando();
  document.body.classList.remove('modo-gravacao');
  mostrar('tela-inicio');
  mostrarRetomar();
  if (escolha.audioModo !== 'aplicativos') Assistente.desligar();
}

// Prévia local só enquanto a janela está visível: com o jogo na frente ela não gasta decodificação/GPU à toa.
document.addEventListener('visibilitychange', () => {
  if (!host) return;
  const pv = $('preview');
  if (document.hidden) pv.srcObject = null;
  else if (!pv.srcObject) pv.srcObject = host.stream;
  host.cos.forEach((co) => { co.preview.srcObject = document.hidden ? null : co.stream; });
});

// ---------- Quem assiste ----------
let viewer = null; // { peer, conn, call, ok }

function overlay(modo, msg) {
  // modo: 'carregando' | 'erro' | 'some'
  const o = $('overlay');
  o.classList.toggle('some', modo === 'some');
  $('carregando').hidden = modo !== 'carregando';
  $('ic-aviso').hidden = modo !== 'erro';
  $('btn-voltar').hidden = modo !== 'erro';
  $('btn-tentar').hidden = modo !== 'erro' || !viewer || viewer.fatal;
  if (msg) $('overlay-msg').textContent = msg;
}

// Nome do espectador: guardado por 1 ano (localStorage + cookie de reserva).
function limparNome(n) { return String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 24); }
function lerNome() {
  try { const n = limparNome(localStorage.getItem('nomeViewer')); if (n) return n; } catch {}
  const m = document.cookie.match(/(?:^|; )nomeViewer=([^;]*)/);
  try { return m ? limparNome(decodeURIComponent(m[1])) : ''; } catch { return ''; }
}
function gravarNome(n) {
  try { localStorage.setItem('nomeViewer', n); } catch {}
  try { document.cookie = 'nomeViewer=' + encodeURIComponent(n) + '; max-age=31536000; path=/; SameSite=Lax'; } catch {}
}

// Identificador estável deste navegador: permite ao host reconhecer uma reconexão.
function cidCliente() {
  try {
    let c = sessionStorage.getItem('cid');
    if (!c) { c = novoCodigo() + novoCodigo(); sessionStorage.setItem('cid', c); }
    return c;
  } catch { return novoCodigo() + novoCodigo(); }
}

function assistir(codigo) {
  codigo = limparCodigo(codigo);
  if (codigo.length !== 6) return alert('Informe o código de 6 caracteres.');
  mostrar('tela-viewer');
  definirModo('cinema'); // modo padrão de quem assiste
  const video = $('remoto');
  video.srcObject = null;
  video.muted = true;
  atualizarSom();
  $('viewer-codigo').textContent = codigo;
  $('badge-res').hidden = true;
  status($('viewer-status'), 'Conectando…');
  overlay('carregando', 'Conectando à sala ' + codigo + '…');

  if (typeof RTCPeerConnection === 'undefined') {
    overlay('erro', 'Este navegador não suporta transmissão ao vivo (WebRTC). Use Chrome, Edge ou Firefox atualizados.');
    return;
  }
  const v = { modo: 'viewer', gravacao: null, codigo, peer: null, conn: null, call: null, ok: false, jaConectou: false, fim: false, aguardando: false, tentativas: 0, bytes: -1, parado: 0, vigia: null, stream: null, fila: [], filhos: new Map(),
    filhosCo: new Map(), cos: new Map(), coPermitido: false, coEstado: 'livre', coLocal: null, coChamada: null, coAviso: '' };
  viewer = v;
  atualizarBotaoGravarViewer();
  atualizarCoUi(v);
  abrirConexao(v);
  v.vigia = setInterval(() => vigiar(v), 2000);
}

function encerrarViewer(v, msg, fatal) {
  if (viewer !== v) return;
  v.fim = true; v.fatal = !!fatal;
  if (v.gravacao) pararGravacao(v); // the broadcast ended: saves what was recorded
  v.coPermitido = false; resetCo(v);
  status($('viewer-status'), 'Desconectado', 'erro');
  overlay('erro', msg);
}

// Perdeu a conexão (internet instável, queda do servidor...): tenta voltar sozinho, sem F5.
function reconectar(v, motivo) {
  if (viewer !== v || v.fim || v.aguardando) return;
  // já viu a transmissão: espera o transmissor voltar (queda de internet/energia) por até 15 min, sem sobrecarregar o servidor
  const espera = v.jaConectou;
  if (espera) {
    v.desde = v.desde || Date.now();
    if (Date.now() - v.desde > 15 * 60000) return encerrarViewer(v, 'O transmissor não voltou. Peça um novo link ou tente novamente.');
  }
  if (!espera && v.tentativas >= 6) return encerrarViewer(v, 'Não foi possível conectar. ' + motivo + ' Dicas: desative VPN/bloqueador de anúncios para este site, tente outra rede (ex.: dados do celular) ou outro navegador.' + (v.diag ? ' [' + v.diag + ']' : ''));
  v.tentativas++;
  v.aguardando = true;
  v.stream = null; v.fila = []; v.filhos.clear();
  atualizarBotaoGravarViewer();
  v.coPermitido = false; resetCo(v); // a sala nos diz de novo se a transmissão conjunta está liberada
  status($('viewer-status'), espera ? 'Aguardando o transmissor voltar…' : `Reconectando… (${v.tentativas}/6)`, 'erro');
  overlay('carregando', espera ? 'A transmissão foi interrompida. Aguardando o transmissor voltar…' : `${motivo} Reconectando… (${v.tentativas}/6)`);
  const velho = v.peer;
  v.peer = null; v.call = null; v.conn = null; v.ok = false; v.bytes = -1; v.parado = 0;
  v.congelado = undefined; v.travRuim = 0; v.travBom = 0; v.travando = false; // the new host-side record starts clean
  try { velho && velho.destroy(); } catch {}
  setTimeout(() => {
    v.aguardando = false;
    if (viewer === v && !v.fim) abrirConexao(v);
  }, espera && v.tentativas > 5 ? 10000 : Math.min(1000 * v.tentativas, 5000));
}

function abrirConexao(v) {
  const st = $('viewer-status');
  const video = $('remoto');
  const peer = criarPeer();
  v.peer = peer;
  const atual = () => viewer === v && v.peer === peer; // ignora eventos de conexões antigas
  v.diag = 'servidor';
  // servidor de salas que nunca responde: não espera o PeerJS desistir sozinho (~20 s)
  setTimeout(() => { if (atual() && !peer.open && !v.ok) { v.diag = 'sem resposta do servidor de salas'; reconectar(v, 'Sem resposta do servidor de salas.'); } }, 10000);

  peer.on('open', () => {
    if (!atual()) return;
    v.diag = 'sala';
    overlay('carregando', v.jaConectou ? 'Aguardando o transmissor voltar…' : 'Procurando a sala ' + v.codigo + '…');
    const conn = peer.connect(PREFIXO_ID + v.codigo, { reliable: true, metadata: { cid: cidCliente(), nome: lerNome() } });
    v.conn = conn;
    const prazo = setTimeout(() => { if (atual() && !v.ok) reconectar(v, 'A sala não respondeu.'); }, 15000);
    v.conn.nomeEnviar = () => { try { conn.open && conn.send({ tipo: 'nome', nome: lerNome() }); } catch {} };
    conn.on('open', () => { v.diag = 'imagem'; if (atual() && !v.ok) overlay('carregando', 'Estabelecendo a conexão direta…'); });
    conn.on('data', (m) => {
      if (!atual() || !m) return;
      if (m.tipo === 'cheio') encerrarViewer(v, 'A sala está cheia (máx. ' + MAX_ESPECTADORES + ').', true);
      if (m.tipo === 'fim') encerrarViewer(v, 'A transmissão terminou.', true);
      if (m.tipo === 'via-relay' && !v.ok) overlay('carregando', 'Recebendo a imagem por repasse…');
      if (m.tipo === 'repassar') { v.fila.push(m); repassarFila(v); }
      if (m.tipo === 'refazer') reconectar(v, 'O repasse caiu.');
      if (m.tipo === 'co-permitido') { v.coPermitido = !!m.ok; if (m.ok) atualizarCoUi(v); else resetCo(v); }
      if (m.tipo === 'co-aceito') comecarCo(v, m.ordem);
      if (m.tipo === 'co-recusado') pararMinha(v, m.motivo === 'ocupado' ? 'A sala já está com o máximo de telas (' + (MAX_CO + 1) + '). Tente de novo depois.' : m.motivo === 'espera' ? 'Aguarde um pouco antes de pedir de novo.' : 'O transmissor não aceitou o pedido.');
      if (m.tipo === 'co-ativo' && m.id) { const t = criarTela(v, String(m.id)); if (t) atualizarTela(v, t, { nome: limparNome(m.nome) || 'Convidado', ordem: Number(m.ordem) || 99 }); }
      if (m.tipo === 'co-fim' && m.id) {
        if (v.peer && m.id === v.peer.id) pararMinha(v, 'Sua transmissão conjunta terminou.');
        else removerTela(v, String(m.id));
      }
    });
    conn.on('close', () => { clearTimeout(prazo); if (atual() && !v.fim) reconectar(v, 'A conexão com a sala caiu.'); });
  });

  peer.on('call', (call) => {
    if (!atual()) return;
    if (call.metadata && call.metadata.co) return receberTelaCo(v, call, atual);
    v.call = call;
    const kbps = (call.metadata && call.metadata.kbps) || 1500;
    call.answer(undefined, { sdpTransform: (sdp) => ajustarSdp(sdp, kbps) }); // não envia nada de volta
    call.on('stream', (stream) => {
      if (!atual()) return;
      v.ok = true; v.jaConectou = true; v.tentativas = 0; v.desde = 0; v.parado = 0; v.bytes = -1;
      v.stream = stream;
      if (v.gravacao && !v.gravacao.atual) abrirParteGravacao(v).catch(() => falharGravacao(v, 'não foi possível retomar a gravação')); // new stream after a reconnection
      atualizarBotaoGravarViewer();
      repassarFila(v);
      video.srcObject = stream;
      video.muted = false;
      video.volume = prefs.vol;
      status(st, 'Ao vivo', 'ok');
      // tenta com som; se o navegador bloquear o autoplay, entra mudo
      video.play().catch(() => {
        video.muted = true;
        video.dataset.autoMudo = '1'; // o navegador bloqueou o som automático: mostra o botão de ativar
        atualizarSom();
        status(st, 'Ao vivo · toque no alto-falante para ativar o som', 'ok');
        return video.play();
      }).catch(() => {});
      atualizarSom();
      acordar();
      overlay('some');
      reduzirAtraso(call);
      const pc = call.peerConnection;
      if (pc) pc.addEventListener('iceconnectionstatechange', () => {
        if (!atual()) return;
        const e = pc.iceConnectionState;
        if (e === 'failed') { v.diag = 'ice-failed'; reconectar(v, 'A conexão direta falhou (rede/firewall bloqueando).'); }
        else if (e === 'disconnected') status(st, 'Conexão instável…', 'erro');
        else if (e === 'connected' || e === 'completed') status(st, 'Ao vivo', 'ok');
      });
    });
    call.on('close', () => { if (atual() && !v.fim) reconectar(v, 'A transmissão foi interrompida.'); });
  });

  // se a sinalização cair com a imagem já chegando, a conexão direta continua: não derruba
  peer.on('disconnected', () => { if (atual() && !v.ok) reconectar(v, 'Conexão com o servidor perdida.'); });
  peer.on('error', (err) => {
    if (!atual()) return;
    if (err.type === 'peer-unavailable') {
      if (!v.jaConectou) return encerrarViewer(v, 'Sala não encontrada. Confira o código.', true);
      return reconectar(v, 'A sala não respondeu.'); // o host pode estar voltando
    }
    v.diag = (err.type || 'erro');
    reconectar(v, 'Erro de conexão.');
  });
}

// Repasse: o host pede que este espectador envie a imagem que já recebe a outro espectador.
// Assim o PC de quem joga codifica poucas vezes, e o resto da sala é atendido pelos espectadores.
// A tela de um convidado (transmissão conjunta, fonte 'co') segue o mesmo caminho: quem a recebe também a repassa.
function repassarFila(v) {
  if (!v.peer) return;
  const esperando = [];
  while (v.fila.length) {
    const m = v.fila.shift();
    const co = m.fonte === 'co';
    const t = co && v.cos.get(m.id);
    const stream = co ? t && t.stream : v.stream;
    if (!stream) { esperando.push(m); continue; } // a imagem ainda não chegou: atende quando chegar
    const kbps = Math.min(m.kbps || 1500, 3500);
    const c = v.peer.call(m.para, stream, { metadata: co ? { kbps, co: m.id } : { kbps }, sdpTransform: (sdp) => ajustarSdp(sdp, kbps) });
    const mapa = co ? v.filhosCo : v.filhos;
    const chave = co ? m.id + '|' + m.para : m.para;
    mapa.set(chave, c);
    const largar = () => { if (mapa.get(chave) === c) mapa.delete(chave); };
    c.on('close', largar); c.on('error', largar);
    limitarEnvio(c, kbps, co && m.fps ? { fps: Math.min(Number(m.fps) || 24, 30) } : {});
  }
  v.fila.push(...esperando);
}

// ---- Transmissão conjunta (lado de quem assiste) ----
// v.cos guarda as telas extras: id do convidado → { nome, ordem, stream, entrada, el, video, rotulo }.
// A minha própria tela, quando eu transmito, entra com o meu id e também serve de origem para quem eu repasso.
function criarTela(v, id) {
  let t = v.cos.get(id);
  if (t) return t;
  if (!/^[\w-]{1,80}$/.test(id) || v.cos.size >= MAX_CO) return null; // no máximo MAX_CO telas extras, com id de formato válido
  const el = document.createElement('div'); el.className = 'tela-co';
  const video = document.createElement('video'); video.muted = true; video.autoplay = true; video.playsInline = true;
  const rotulo = document.createElement('span'); rotulo.className = 'rotulo-co';
  el.append(video, rotulo);
  $('telas').append(el);
  t = { id, nome: 'Convidado', ordem: 99, stream: null, entrada: null, el, video, rotulo };
  v.cos.set(id, t);
  organizarTelas(v);
  return t;
}

function atualizarTela(v, t, dados) {
  Object.assign(t, dados);
  t.rotulo.textContent = t.nome;
  if (t.stream && t.video.srcObject !== t.stream) { t.video.srcObject = t.stream; t.video.play().catch(() => {}); }
  organizarTelas(v);
}

function removerTela(v, id) {
  const t = v.cos.get(id);
  if (!t) return;
  v.cos.delete(id);
  const e = t.entrada; t.entrada = null;
  try { e && e.close(); } catch {}
  v.filhosCo.forEach((c, k) => { if (k.startsWith(id + '|')) { try { c.close(); } catch {} v.filhosCo.delete(k); } });
  v.fila = v.fila.filter((m) => !(m.fonte === 'co' && m.id === id));
  t.video.srcObject = null;
  t.el.remove();
  organizarTelas(v);
}

// Grade automática: 1 tela ocupa tudo, 2 ficam lado a lado, 3 e 4 formam duas linhas (a terceira, sozinha, centraliza).
function organizarTelas(v) {
  if (viewer !== v) return;
  const ts = [...v.cos.values()].sort((a, b) => a.ordem - b.ordem);
  const n = 1 + ts.length;
  $('player').classList.toggle('dividido', n > 1);
  $('telas').style.setProperty('--linhas', n > 2 ? 2 : 1);
  ts.forEach((t, i) => {
    t.el.style.order = i + 1; // a principal fica sempre em primeiro (order 0)
    t.el.style.gridColumn = n === 3 && i === ts.length - 1 ? '1 / -1' : '';
  });
}

function atualizarCoUi(v) {
  const b = $('btn-co-pedir'), est = v.coEstado;
  const podeCapturar = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  b.hidden = !podeCapturar || !(v.coPermitido || est !== 'livre');
  b.disabled = est === 'escolhendo';
  b.classList.toggle('perigo', est === 'transmitindo');
  b.querySelector('span').textContent = est === 'transmitindo' ? 'Parar minha transmissão' : est === 'aguardando' ? 'Cancelar pedido' : 'Transmitir junto';
  $('co-msg').textContent = est === 'aguardando' ? 'Aguardando o transmissor aprovar…' : est === 'transmitindo' ? 'Sua tela está na sala.' : v.coAviso;
}

// Para só a minha transmissão: solta a captura e a chamada e tira a minha tela da grade.
function pararMinha(v, aviso = '') {
  const local = v.coLocal, saida = v.coChamada, meu = v.peer && v.peer.id;
  v.coLocal = null; v.coChamada = null; v.coEstado = 'livre'; v.coAviso = aviso;
  if (local) local.getTracks().forEach((t) => { t.onended = null; t.stop(); });
  try { saida && saida.close(); } catch {}
  if (meu) removerTela(v, meu);
  atualizarCoUi(v);
}

// Volta ao estado normal: minha transmissão, todas as telas extras e o que eu repassava (mantém a permissão da sala).
function resetCo(v, aviso = '') {
  pararMinha(v, aviso);
  [...v.cos.keys()].forEach((id) => removerTela(v, id));
  v.filhosCo.forEach((c) => { try { c.close(); } catch {} });
  v.filhosCo.clear();
  v.fila = v.fila.filter((m) => m.fonte !== 'co');
  organizarTelas(v);
}

function pararCo(v) {
  if (v.coEstado === 'livre') return;
  try { v.conn && v.conn.open && v.conn.send({ tipo: v.coEstado === 'transmitindo' ? 'co-parou' : 'co-cancelar' }); } catch {}
  pararMinha(v);
}

async function capturarTelaCo() {
  try {
    return await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 24 } },
      audio: false,
      selfBrowserSurface: 'exclude', // não oferece esta própria página (a imagem se repetiria infinitamente)
    });
  } catch (e) {
    if (e.name !== 'NotAllowedError') alert('Não foi possível capturar a tela: ' + e.message);
    return null;
  }
}

// O pedido sai depois de escolher a tela (o navegador exige um clique para abrir o seletor).
async function pedirTransmitirJunto(v) {
  if (v.coEstado !== 'livre') return pararCo(v);
  v.coEstado = 'escolhendo'; v.coAviso = '';
  atualizarCoUi(v);
  const s = await capturarTelaCo();
  if (viewer !== v || v.coEstado !== 'escolhendo') { if (s) s.getTracks().forEach((t) => t.stop()); return; }
  if (!s) return pararMinha(v);
  if (!v.conn || !v.conn.open) { s.getTracks().forEach((t) => t.stop()); return pararMinha(v, 'Sem conexão com a sala. Tente de novo.'); }
  v.coLocal = s;
  s.getVideoTracks()[0].onended = () => pararCo(v); // botão "Parar compartilhamento" do navegador
  v.coEstado = 'aguardando';
  v.conn.send({ tipo: 'co-pedir' });
  atualizarCoUi(v);
}

// O transmissor aceitou: envia a minha tela para a sala e mostra a própria imagem na grade.
function comecarCo(v, ordem) {
  if (v.coEstado !== 'aguardando' || !v.coLocal || !v.peer) return;
  v.coEstado = 'transmitindo';
  const minha = criarTela(v, v.peer.id);
  if (!minha) return pararCo(v);
  atualizarTela(v, minha, { nome: 'Você', ordem: ordem || 99, stream: v.coLocal });
  const call = v.peer.call(PREFIXO_ID + v.codigo, v.coLocal, { metadata: { co: true }, sdpTransform: (sdp) => ajustarSdp(sdp, 1500) });
  v.coChamada = call;
  limitarEnvio(call, 1500, { fps: 24 });
  const caiu = () => { if (v.coChamada === call) { pararCo(v); v.coAviso = 'A transmissão conjunta caiu.'; atualizarCoUi(v); } };
  call.on('close', caiu); call.on('error', caiu);
  atualizarCoUi(v);
  repassarFila(v);
}

// Tela de um convidado vinda da sala (do host ou de quem me repassa).
function receberTelaCo(v, call, atual) {
  const id = String(call.metadata.co);
  call.answer(undefined, { sdpTransform: (sdp) => ajustarSdp(sdp, (call.metadata && call.metadata.kbps) || 1000) });
  const t = criarTela(v, id);
  if (!t) return call.close();
  t.entrada = call;
  call.on('stream', (stream) => {
    if (!atual() || t.entrada !== call || t.stream === stream) return;
    atualizarTela(v, t, { stream });
    repassarFila(v);
  });
  call.on('close', () => { if (atual() && t.entrada === call && v.cos.get(id) === t) { t.entrada = null; removerTela(v, id); } });
}

// Limita o envio de uma chamada: bitrate e, se pedido, fps e escala da resolução. Espera a conexão fechar (uma fila por chamada)
// e não refaz o ajuste quando nada mudou, para não gastar CPU nem empilhar temporizadores.
function limitarEnvio(call, kbps, extra = {}) {
  call._desejo = { kbps, extra };
  if (call._esperando) return;
  call._esperando = true;
  let tentativas = 0;
  const tentar = () => {
    const pc = call.peerConnection;
    if (!pc || pc.connectionState !== 'connected') {
      if (tentativas++ < 60) setTimeout(tentar, 250); else call._esperando = false;
      return;
    }
    call._esperando = false;
    const { kbps: kb, extra: ex } = call._desejo;
    const chave = kb + '|' + (ex.fps || '') + '|' + (ex.escala || '');
    if (call._limite === chave) return;
    call._limite = chave;
    pc.getSenders().forEach((snd) => {
      if (!snd.track || snd.track.kind !== 'video') return;
      const p = snd.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = kb * 1000;
      if (ex.fps) p.encodings[0].maxFramerate = ex.fps;
      if (ex.escala) p.encodings[0].scaleResolutionDownBy = ex.escala;
      snd.setParameters(p).catch(() => { call._limite = ''; });
    });
  };
  tentar();
}

// Vigia: se pararem de chegar dados por ~10 s com a conexão aparentemente viva, reconecta.
async function vigiar(v) {
  if (viewer !== v || v.fim || v.aguardando || !v.ok || !v.call || !v.call.peerConnection) return;
  try {
    const st = await v.call.peerConnection.getStats();
    let total = 0, video = null;
    st.forEach((r) => {
      if (r.type !== 'inbound-rtp') return;
      total += r.bytesReceived || 0;
      if (r.kind === 'video') video = r;
    });
    if (total === v.bytes) v.parado++; else v.parado = 0;
    v.bytes = total;
    if (v.parado >= 5) { v.parado = 0; reconectar(v, 'A imagem parou de chegar.'); return; }
    if (video) relatarTravamento(v, video);
  } catch {}
}

// Tells the host when the video freezes or loses many packets, so it can suggest the automatic adjustment.
// freezeCount/totalFreezesDuration only exist in Chromium-based browsers; elsewhere only packet loss counts.
function relatarTravamento(v, r) {
  const congelado = (r.totalFreezesDuration || 0) - (v.congelado || 0);
  const recebidos = (r.packetsReceived || 0) - (v.pacotes || 0);
  const perdidos = (r.packetsLost || 0) - (v.perdidos || 0);
  const primeira = v.congelado === undefined;
  v.congelado = r.totalFreezesDuration || 0; v.pacotes = r.packetsReceived || 0; v.perdidos = r.packetsLost || 0;
  if (primeira) return;
  const ruim = congelado >= 0.5 || (recebidos > 20 && perdidos / (recebidos + perdidos) > 0.08);
  if (ruim) { v.travBom = 0; v.travRuim = (v.travRuim || 0) + 1; } else { v.travRuim = 0; v.travBom = (v.travBom || 0) + 1; }
  const novo = v.travRuim >= 2 ? true : v.travBom >= 3 ? false : !!v.travando;
  if (novo === !!v.travando) return;
  v.travando = novo;
  try { v.conn && v.conn.open && v.conn.send({ tipo: 'travando', on: novo }); } catch {}
}

function reduzirAtraso(call) {
  const pc = call.peerConnection;
  if (!pc) return;
  pc.getReceivers().forEach((r) => {
    const ms = r.track && r.track.kind === 'audio' ? 120 : 50; // áudio com mais folga: evita falhas e cortes
    try { if ('jitterBufferTarget' in r) r.jitterBufferTarget = ms; } catch {}
    try { if ('playoutDelayHint' in r) r.playoutDelayHint = ms / 1000; } catch {}
  });
}


function sairViewer() {
  if (!viewer) return;
  if (viewer.gravacao) pararGravacao(viewer); // flush the recording before the stream goes away
  viewer.fim = true;
  clearInterval(viewer.vigia);
  if (viewer.coEstado !== 'livre') try { viewer.conn && viewer.conn.open && viewer.conn.send({ tipo: 'co-parou' }); } catch {}
  viewer.coPermitido = false; resetCo(viewer);
  try { viewer.peer && viewer.peer.destroy(); } catch {}
  viewer = null;
  atualizarBotaoGravarViewer();
  $('remoto').srcObject = null;
  history.replaceState(null, '', location.pathname);
  mostrar('tela-inicio');
}

// ---------- Eventos ----------
$('btn-compartilhar').onclick = () => iniciarHost();
$('btn-gravar-tela').onclick = () => iniciarHost('gravacao');
if (!formatosGravacao().length) { $('btn-gravar-tela').disabled = true; $('btn-gravar-tela').title = 'Este navegador não suporta gravação de vídeo.'; }
$('btn-retomar').onclick = () => { const s = salaSalva(); if (s) { retomarCodigo = s.codigo; iniciarHost(); } };
$('btn-descartar').onclick = () => { esquecerSala(); mostrarRetomar(); };
mostrarRetomar();
$('btn-parar').onclick = pararHost;
$('btn-trocar').onclick = trocarFonte;
$('btn-gravar').onclick = () => { if (host) host.gravacao ? pararGravacao(host) : iniciarGravacao(); };
$('btn-gravar-viewer').onclick = () => { if (viewer) viewer.gravacao ? pararGravacao(viewer) : iniciarGravacao(viewer); };
function atualizarBotaoRepasse() {
  const b = $('btn-repasse'), lig = escolha.repasse !== false;
  b.querySelector('span').textContent = lig ? 'Repasse entre espectadores: ligado' : 'Repasse entre espectadores: desligado';
  b.classList.toggle('desligado', !lig);
}
$('btn-repasse').onclick = () => {
  escolha.repasse = escolha.repasse === false;
  if (host) host.repasse = escolha.repasse;
  salvarEscolha(); atualizarBotaoRepasse();
};
atualizarBotaoRepasse();
$('btn-co').onclick = () => { if (host) definirCoPermitido(!host.coPermitido); };
function atualizarBotaoAuto() {
  const b = $('btn-auto'), lig = escolha.auto !== false;
  b.querySelector('span').textContent = lig ? 'Ajuste automático: ligado' : 'Ajuste automático: desligado';
  b.classList.toggle('desligado', !lig);
}
$('btn-auto').onclick = () => {
  escolha.auto = escolha.auto === false;
  if (host) { host.nivel = 0; host.ruim = 0; host.bom = 0; atualizarQualidade(); } // reapplies limits for the new mode
  salvarEscolha(); atualizarBotaoAuto(); mostrarRede(); mostrarAvisoTravando();
};
atualizarBotaoAuto();
$('live-res').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  escolha.res = Number(b.dataset.v); aplicarQualidadeAoVivo();
};
$('live-fps').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  escolha.fps = Number(b.dataset.v); aplicarQualidadeAoVivo();
};
$('btn-audio-host').onclick = () => {
  if (!host || !host.audioReal) return;
  host.audioLigado = !host.audioLigado;
  host.stream.getAudioTracks().forEach((t) => (t.enabled = host.audioLigado));
  atualizarBotaoAudio();
  if (host.audioLigado) host.silencioDesde = Date.now();
};
$('seg-conteudo').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  conteudo = b.dataset.v; marcarSeg('seg-conteudo', conteudo); aplicarConteudo();
};
$('btn-copiar').onclick = async () => {
  const btn = $('btn-copiar'), rot = btn.querySelector('span');
  if (await copiar($('host-link').value)) {
    rot.textContent = 'Link copiado!'; btn.classList.add('ok'); trocarIcone(btn, 'i-check');
  } else { $('host-link').select(); rot.textContent = 'Selecione e copie (Ctrl+C)'; }
  setTimeout(() => { rot.textContent = 'Copiar link da sala'; btn.classList.remove('ok'); trocarIcone(btn, 'i-copy'); }, 2000);
};
$('btn-copiar-codigo').onclick = async () => {
  const b = $('btn-copiar-codigo');
  await copiar(host ? host.codigo : '');
  b.lastChild.textContent = 'Copiado!';
  setTimeout(() => (b.lastChild.textContent = 'Código'), 1500);
};
$('btn-enviar').onclick = () => {
  navigator.share({ title: 'Compartilhar Tela', text: 'Assista minha tela ao vivo:', url: $('host-link').value }).catch(() => {});
};
$('form-assistir').onsubmit = (e) => { e.preventDefault(); assistir($('codigo').value); };
$('codigo').oninput = (e) => { e.target.value = limparCodigo(e.target.value); };
$('btn-sair').onclick = sairViewer;
// mede a barra de controles para o modo cinema deixar o vídeo ocupar exatamente o resto da tela
if (window.ResizeObserver) {
  new ResizeObserver(() => document.documentElement.style.setProperty('--barra-h', Math.ceil($('barra-vista').getBoundingClientRect().height) + 'px')).observe($('barra-vista'));
}
const campoNome = $('viewer-nome');
campoNome.value = lerNome();
campoNome.addEventListener('input', () => {
  const n = limparNome(campoNome.value);
  gravarNome(n);
  clearTimeout(campoNome.t);
  campoNome.t = setTimeout(() => { if (viewer && viewer.conn && viewer.conn.nomeEnviar) viewer.conn.nomeEnviar(); }, 400);
});
$('btn-voltar').onclick = sairViewer;
$('btn-tentar').onclick = () => { if (viewer) { const c = viewer.codigo; sairViewer(); assistir(c); } };
$('btn-sair-vista').onclick = sairViewer;
$('btn-co-pedir').onclick = () => { if (viewer) pedirTransmitirJunto(viewer); };

// ---------- Player: som, modos de exibição, ajuste e tamanho ----------
const prefs = { vol: 1, fit: 'contain', tam: '100' };
try { Object.assign(prefs, JSON.parse(localStorage.getItem('viewPrefs') || '{}')); } catch {}
function salvarPrefs() { try { localStorage.setItem('viewPrefs', JSON.stringify(prefs)); } catch {} }

let modoView = 'normal'; // normal | cinema | janela (tela cheia no monitor e PiP são independentes)

function atualizarSom() {
  const v = $('remoto');
  const mudo = v.muted || v.volume === 0;
  $('btn-ativar-som').hidden = !(mudo && v.dataset.autoMudo === '1' && v.srcObject && v.srcObject.getAudioTracks().length > 0);
  trocarIcone($('btn-som'), mudo ? 'i-mute' : 'i-volume');
  $('btn-som').title = mudo ? 'Ativar som (M)' : 'Silenciar (M)';
  $('vol').value = v.muted ? 0 : v.volume;
}
function alternarMudo() {
  const v = $('remoto');
  delete v.dataset.autoMudo;
  if (v.muted || v.volume === 0) { v.muted = false; if (v.volume === 0) v.volume = prefs.vol || 1; }
  else v.muted = true;
  atualizarSom();
}
$('btn-som').onclick = alternarMudo;
$('btn-ativar-som').onclick = (e) => { e.stopPropagation(); alternarMudo(); };
$('vol').oninput = (e) => {
  const v = $('remoto'), n = Number(e.target.value);
  delete v.dataset.autoMudo;
  v.volume = n; v.muted = n === 0;
  if (n > 0) { prefs.vol = n; salvarPrefs(); }
  atualizarSom();
};

// Destaca na barra o modo atual e esconde o seletor de tamanho fora do modo "na página".
function atualizarVista() {
  const fs = !!document.fullscreenElement;
  const pip = !!document.pictureInPictureElement;
  $('seg-modo').querySelectorAll('button').forEach((b) => {
    const m = b.dataset.modo;
    b.classList.toggle('on', m === 'monitor' ? fs : m === 'pip' ? pip : (!fs && m === modoView));
  });
  $('btn-tela-cheia').classList.toggle('on', fs);
  $('g-tam').hidden = modoView !== 'normal' || fs;
}

// Em cinema/janela o palco é movido para o <body>: assim o position:fixed é sempre
// relativo à janela do navegador, sem ser afetado por nenhum elemento pai.
const marcadorPalco = document.createComment('palco');
$('palco').before(marcadorPalco);

function definirModo(m) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  modoView = m;
  const palco = $('palco');
  if (m === 'normal') {
    if (palco.parentNode === document.body) marcadorPalco.after(palco);
  } else if (palco.parentNode !== document.body) {
    document.body.append(palco);
  }
  palco.classList.toggle('m-cinema', m === 'cinema');
  palco.classList.toggle('m-janela', m === 'janela');
  document.body.classList.toggle('cinema-ativo', m === 'cinema');
  document.body.classList.toggle('janela-ativa', m === 'janela');
  atualizarVista();
}
function alternarModo(m) { definirModo(modoView === m ? 'normal' : m); }

function alternarMonitor() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else $('player').requestFullscreen().catch(() => {});
}
async function alternarPip() {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await $('remoto').requestPictureInPicture();
  } catch {}
}
function sairModos() {
  definirModo('normal');
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
}

$('btn-tela-cheia').onclick = alternarMonitor;
if (!document.pictureInPictureEnabled) document.querySelector('#seg-modo [data-modo="pip"]').hidden = true;
$('seg-modo').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const m = b.dataset.modo;
  if (m === 'monitor') alternarMonitor();
  else if (m === 'pip') alternarPip();
  else definirModo(m);
};

function aplicarPrefs() {
  $('player').style.setProperty('--fit', prefs.fit);
  $('palco').style.setProperty('--larg', prefs.tam === '100' ? '100%' : prefs.tam + 'px');
  marcarSeg('seg-fit', prefs.fit);
  marcarSeg('seg-tam', prefs.tam);
}
$('seg-fit').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  prefs.fit = b.dataset.v; salvarPrefs(); aplicarPrefs();
};
$('seg-tam').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  prefs.tam = b.dataset.v; salvarPrefs(); aplicarPrefs();
};
aplicarPrefs();
atualizarVista();

document.addEventListener('fullscreenchange', atualizarVista);
$('remoto').addEventListener('enterpictureinpicture', atualizarVista);
$('remoto').addEventListener('leavepictureinpicture', atualizarVista);

// Atalhos: F monitor · T janela cheia · C cinema · P flutuar · M mudo · Esc volta
document.addEventListener('keydown', (e) => {
  if (!viewer || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.tagName === 'INPUT' && e.target.id !== 'vol') return;
  const k = e.key.toLowerCase();
  if (k === 'f') alternarMonitor();
  else if (k === 't') alternarModo('janela');
  else if (k === 'c') alternarModo('cinema');
  else if (k === 'p' && document.pictureInPictureEnabled) alternarPip();
  else if (k === 'm') alternarMudo();
  else if (k === 'escape') { if (modoView !== 'normal') definirModo('normal'); }
  else return;
  acordar();
});

// Controles do vídeo somem quando o mouse fica parado
let ociosoTimer;
function acordar() {
  const p = $('player');
  p.classList.remove('ocioso');
  clearTimeout(ociosoTimer);
  ociosoTimer = setTimeout(() => { if (viewer && viewer.ok) p.classList.add('ocioso'); }, 2800);
}
['mousemove', 'touchstart', 'click'].forEach((ev) => $('player').addEventListener(ev, acordar, { passive: true }));
// o primeiro clique no vídeo também ativa o som quando o navegador o bloqueou
$('player').addEventListener('click', (e) => { const v = $('remoto'); if (v.dataset.autoMudo === '1' && !e.target.closest('.controles')) alternarMudo(); });
$('player').addEventListener('dblclick', alternarMonitor);
$('remoto').addEventListener('resize', () => {
  const v = $('remoto');
  if (!v.videoWidth) return;
  $('badge-res').textContent = `${v.videoWidth}×${v.videoHeight}`;
  $('badge-res').hidden = false;
});
// (não paramos as capturas no beforeunload: o navegador as encerra sozinho ao fechar a página, e navegar para um
// endereço externo como compartilhartela-audio:// também dispara esse evento sem sair da página)

iniciarSeletores();

if ($('btn-fechar-aviso-janela')) {
  $('btn-fechar-aviso-janela').onclick = dispensarAvisoJanela;
}

document.querySelectorAll('.btn-dica').forEach((d) => {
  d.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
  };
});

// Compartilhar exige getDisplayMedia (indisponível em celulares).
if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
  $('btn-compartilhar').disabled = true;
  $('btn-compartilhar').lastChild.textContent = 'Compartilhar (indisponível neste dispositivo)';
  $('btn-gravar-tela').disabled = true;
}

// Entrar direto por link ?sala=CODIGO (página focada só no player)
const salaUrl = new URLSearchParams(location.search).get('sala');
if (salaUrl) {
  // links de sala são temporários: não devem aparecer no Google
  const robots = document.createElement('meta');
  robots.name = 'robots'; robots.content = 'noindex, nofollow';
  document.head.append(robots);
  assistir(salaUrl);
}

// Animações de entrada ao rolar
(function () {
  const itens = document.querySelectorAll('.reveal');
  if (!('IntersectionObserver' in window)) return itens.forEach((i) => i.classList.add('visivel'));
  const obs = new IntersectionObserver((es) => es.forEach((e) => {
    if (e.isIntersecting) { e.target.classList.add('visivel'); obs.unobserve(e.target); }
  }), { threshold: 0.12 });
  itens.forEach((i) => obs.observe(i));
})();

// ---------- PWA ----------
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
let promptInstalar = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  promptInstalar = e;
  $('btn-instalar').hidden = false;
});
$('btn-instalar').onclick = async () => {
  if (!promptInstalar) return;
  promptInstalar.prompt();
  await promptInstalar.userChoice;
  promptInstalar = null;
  $('btn-instalar').hidden = true;
};

// Destaque de luz que acompanha o mouse nos cards da página inicial
document.addEventListener('mousemove', (e) => {
  const alvo = e.target.closest && e.target.closest('.bx, .uso');
  if (!alvo) return;
  const r = alvo.getBoundingClientRect();
  alvo.style.setProperty('--mx', e.clientX - r.left + 'px');
  alvo.style.setProperty('--my', e.clientY - r.top + 'px');
}, { passive: true });
