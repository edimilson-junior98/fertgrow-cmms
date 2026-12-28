/* ==========================================================================
   FertGrow CMMS — Parada de Manutenção (aba dentro de Estoque)
   Importa a planilha de escopo da parada (abas "ESCOPO P01", "ESCOPO P02",
   "ESCOPO P03", "ESCOPO DES"...) e consolida os materiais por CÓDIGO: o mesmo
   material aparece em vários setores/equipamentos, mas a compra é uma só.
   Cada linha do escopo vira um registro em db.paradaEscopo; a visão
   "Consolidado" soma por código (com a quebra por setor), cruza com o saldo do
   Estoque e permite gerar a Solicitação de Compra (mesmo modal/e-mail da aba
   Itens) só com o que ainda está pendente. O nº de SC que vem na planilha é IGNORADO (decisão do usuário, 2026-12-21):
   só conta o que foi solicitado por esta aba,
   ou foi solicitado por aqui, não entra de novo na sugestão.
   ========================================================================== */

let _parSetor = '';                 // '' = todos os setores
let _parModo = 'consolidado';       // 'consolidado' | 'detalhado'
let _parStatus = '';                // '' | 'Sem SC' | 'Parcial' | 'Solicitado' | 'Com SC'
let _parBusca = '';
let _parBuscaTimer = null;
let _parDescontarSaldo = true;      // sugestão de compra desconta o saldo do Estoque acima do mínimo
let _parSelecionados = new Set();   // códigos marcados para solicitar
let _parAbertos = new Set();        // códigos com a lista de equipamentos expandida
let _parOrdem = { consolidado: null, detalhado: null };   // { col, dir: 1 | -1 } por visão
let _parFiltrosCol = { consolidado: {}, detalhado: {} };  // filtro digitado em cada coluna

// Colunas filtráveis/ordenáveis. tipo 'num' aceita >x, >=x, <x, <=x, =x, a-b ou um número.
function parColunas(modo, setorCols) {
  if (modo === 'consolidado') return [
    { k: 'codigo', t: 'txt', v: g => g.codigo },
    { k: 'descricao', t: 'txt', v: g => g.descricao, extra: g => g.codigo },
    { k: 'unidade', t: 'txt', v: g => g.unidade },
    ...setorCols.map(s => ({ k: 'setor:' + s, t: 'num', v: g => g.porSetor[s] || 0 })),
    { k: 'total', t: 'num', v: g => g.total },
    { k: 'saldo', t: 'num', v: g => g.saldo },
    { k: 'minimo', t: 'num', v: g => g.minimo },
    { k: 'sugestao', t: 'num', v: g => g.sugestao },
    { k: 'valorUnit', t: 'num', v: g => g.valorUnit || 0 },
    { k: 'valorPendente', t: 'num', v: g => g.valorPendente },
    { k: 'sc', t: 'txt', v: g => [...g.scs].join(', ') },
    { k: 'status', t: 'txt', v: g => g.status },
  ];
  return [
    { k: 'setor', t: 'txt', v: l => l.setor },
    { k: 'equipamento', t: 'txt', v: l => l.equipamento },
    { k: 'item', t: 'txt', v: l => l.item },
    { k: 'tarefa', t: 'txt', v: l => l.tarefa || l.atividade },
    { k: 'qtde', t: 'num', v: l => l.qtde },
    { k: 'unidade', t: 'txt', v: l => l.unidade },
    { k: 'codigo', t: 'txt', v: l => l.codigo },
    { k: 'descricao', t: 'txt', v: l => l.descricao, extra: l => l.codigo },
    { k: 'valor', t: 'num', v: l => l.qtde * (l.valorUnit || 0) },
    { k: 'sc', t: 'txt', v: l => l._sc },
    { k: 'status', t: 'txt', v: l => l._status },
  ];
}
function parNum(x) { const n = Number(String(x).trim().replace(/\./g, (m, i, str) => /,/.test(str) ? '' : m).replace(',', '.')); return isNaN(n) ? null : n; }
function parTesteNumerico(expr) {
  const e = String(expr).replace(/\s+/g, '');
  if (!e) return null;
  let m = e.match(/^(>=|<=|>|<|=)(.+)$/);
  if (m) {
    const n = parNum(m[2]); if (n === null) return () => false;
    return { '>=': v => v >= n - 1e-9, '<=': v => v <= n + 1e-9, '>': v => v > n + 1e-9, '<': v => v < n - 1e-9, '=': v => Math.abs(v - n) < 1e-6 }[m[1]];
  }
  m = e.match(/^(-?[\d.,]+)(?:-|\.\.|a)(-?[\d.,]+)$/i);
  if (m) { const a = parNum(m[1]), b = parNum(m[2]); if (a === null || b === null) return () => false; const lo = Math.min(a, b), hi = Math.max(a, b); return v => v >= lo - 1e-9 && v <= hi + 1e-9; }
  const n = parNum(e); if (n === null) return () => false;
  return v => Math.abs(v - n) < 1e-6;
}
function parAplicarColunas(itens, modo, setorCols) {
  const cols = parColunas(modo, setorCols);
  const filtros = _parFiltrosCol[modo] || {};
  cols.forEach(c => {
    const f = String(filtros[c.k] || '').trim();
    if (!f) return;
    if (c.t === 'num') { const teste = parTesteNumerico(f); if (teste) itens = itens.filter(x => teste(Number(c.v(x)) || 0)); }
    else { const q = parNorm(f); itens = itens.filter(x => parNorm(c.v(x)).includes(q) || (c.extra && parNorm(c.extra(x)).includes(q))); }
  });
  const ord = _parOrdem[modo];
  const col = ord && cols.find(c => c.k === ord.col);
  if (col) {
    itens = [...itens].sort((a, b) => {
      const va = col.v(a), vb = col.v(b);
      const r = col.t === 'num' ? (Number(va) || 0) - (Number(vb) || 0) : String(va || '').localeCompare(String(vb || ''), 'pt-BR', { numeric: true });
      return r * ord.dir;
    });
  }
  return itens;
}
// Cabeçalho ordenável + linha de filtros, para a visão atual.
function parTh(k, label, alinhaDir, titulo) {
  const o = _parOrdem[_parModo];
  const filtrado = !!String((_parFiltrosCol[_parModo] || {})[k] || '').trim();
  const ativo = (o && o.col === k) || filtrado;
  const icone = o && o.col === k ? (o.dir === 1 ? '↑' : '↓') : filtrado ? Icon('filter', 10) : '▾';
  return `<th style="white-space:nowrap;${alinhaDir ? 'text-align:right;' : ''}${ativo ? 'color:var(--accent);' : ''}"${titulo ? ` title="${escapeHtml(titulo)}"` : ''}>${label}<button type="button" class="par-sort-btn" data-par-sort="${escapeHtml(k)}" title="Classificar"
    style="margin-left:6px;padding:0 5px;min-width:20px;height:18px;line-height:16px;font-size:11px;border-radius:4px;cursor:pointer;vertical-align:middle;
    background:${ativo ? 'var(--accent)' : 'var(--surface-2)'};color:${ativo ? 'var(--bg, #0b0f14)' : 'var(--text-muted)'};border:1px solid ${ativo ? 'var(--accent)' : 'var(--border)'};">${icone}</button></th>`;
}
// Menu "Classificar" igual ao Excel, aberto pela setinha do título da coluna.
const PAR_COLS_TEXTO_MENU = { descricao: 'Filtrar por descrição ou código…' };
let _parMenuTimer = null;
function parMenuClassificar(btn, aoMudar) {
  document.getElementById('parSortMenu')?.remove();
  const k = btn.dataset.parSort;
  const filtroAtual = String((_parFiltrosCol[_parModo] || {})[k] || '');
  const col = parColunas(_parModo, []).find(c => c.k === k) || { t: k.startsWith('setor:') ? 'num' : 'txt' };
  const num = col.t === 'num';
  const o = _parOrdem[_parModo];
  const menu = document.createElement('div');
  menu.id = 'parSortMenu';
  const r = btn.getBoundingClientRect();
  menu.style.cssText = `position:fixed;z-index:9999;top:${r.bottom + 4}px;left:${Math.min(r.left, window.innerWidth - 250)}px;min-width:230px;background:var(--surface, #161b22);border:1px solid var(--border);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.35);padding:4px;font-size:13px;`;
  const item = (dir, texto, marcado) => `<div data-dir="${dir}" style="padding:8px 12px;border-radius:6px;cursor:pointer;display:flex;gap:8px;align-items:center;${marcado ? 'color:var(--accent);font-weight:600;' : ''}"
    onmouseover="this.style.background='var(--surface-2)'" onmouseout="this.style.background=''">${texto}</div>`;
  const campo = PAR_COLS_TEXTO_MENU[k] ? `<div style="padding:6px 6px 4px;"><input id="parMenuFiltro" value="${escapeHtml(filtroAtual)}" placeholder="${PAR_COLS_TEXTO_MENU[k]}" autocomplete="off"
      style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid ${filtroAtual.trim() ? 'var(--accent)' : 'var(--border)'};border-radius:6px;padding:7px 9px;color:var(--text);font-size:13px;"></div>
      ${filtroAtual.trim() ? item('limpar', '✕ Limpar filtro', false) : ''}<div style="height:1px;background:var(--border);margin:4px 0;"></div>` : '';
  menu.innerHTML = campo +
    item(1, num ? '↑ Classificar do Menor para o Maior' : '↑ Classificar de A a Z', o && o.col === k && o.dir === 1) +
    item(-1, num ? '↓ Classificar do Maior para o Menor' : '↓ Classificar de Z a A', o && o.col === k && o.dir === -1) +
    (o ? `<div style="height:1px;background:var(--border);margin:4px 0;"></div>` + item(0, '✕ Limpar classificação', false) : '');
  document.body.appendChild(menu);
  menu.addEventListener('click', e => {
    const el = e.target.closest('[data-dir]'); if (!el) return;
    if (el.dataset.dir === 'limpar') {
      _parFiltrosCol[_parModo] = { ..._parFiltrosCol[_parModo], [k]: '' };
      menu.remove(); aoMudar(); return;
    }
    const dir = Number(el.dataset.dir);
    _parOrdem[_parModo] = dir ? { col: k, dir } : null;
    menu.remove(); aoMudar();
  });
  const inp = menu.querySelector('#parMenuFiltro');
  if (inp) {
    inp.focus(); inp.selectionStart = inp.selectionEnd = inp.value.length;
    const aplicar = (fechar) => {
      clearTimeout(_parMenuTimer);
      _parFiltrosCol[_parModo] = { ..._parFiltrosCol[_parModo], [k]: inp.value };
      if (fechar) menu.remove();
      aoMudar();
      // a tabela foi redesenhada: reabre o menu na seta nova, mantendo o que foi digitado
      const novo = !fechar && document.querySelector(`[data-par-sort="${CSS.escape(k)}"]`);
      if (novo) parMenuClassificar(novo, aoMudar);
    };
    inp.addEventListener('input', () => { clearTimeout(_parMenuTimer); _parMenuTimer = setTimeout(() => aplicar(false), 450); });
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { aplicar(true); } if (e.key === 'Escape') menu.remove(); });
  }
  setTimeout(() => {
    const fechar = e => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('mousedown', fechar); } };
    document.addEventListener('mousedown', fechar);
  });
}

// Lixeira local: toda exclusão guarda as linhas apagadas neste navegador para
// poder desfazer (pilha das últimas exclusões). Não sincroniza — é só a rede de
// segurança de quem apagou.
const PAR_LIXEIRA_KEY = 'fertgrow_parada_lixeira';
function parLixeira() { try { return JSON.parse(localStorage.getItem(PAR_LIXEIRA_KEY)) || []; } catch (e) { return []; } }
function parGuardarLixeira(linhas, descricao, extra) {
  if (!linhas.length) return;
  const pilha = parLixeira();
  pilha.push({ data: new Date().toLocaleString('pt-BR'), descricao, linhas: JSON.parse(JSON.stringify(linhas)), ...(extra || {}) });
  while (pilha.length > 10) pilha.shift();
  for (;;) {
    try { localStorage.setItem(PAR_LIXEIRA_KEY, JSON.stringify(pilha)); return; }
    catch (e) { if (pilha.length <= 1) return; pilha.shift(); }
  }
}
function parRestaurarLixeira() {
  const pilha = parLixeira();
  const op = pilha.pop();
  if (!op) return;
  try { localStorage.setItem(PAR_LIXEIRA_KEY, JSON.stringify(pilha)); } catch (e) {}
  const existentes = new Set(Store.all('paradaEscopo').map(l => l.id));
  let n = 0;
  op.linhas.forEach(l => { if (!existentes.has(l.id)) { Store.addSilent('paradaEscopo', l); n++; } });
  if (op.paradaImport && !Store.config.paradaImport) Store.config = { ...Store.config, paradaImport: op.paradaImport };
  else Store.persist();
  App.toast(`${n} linha(s) restaurada(s).`, 'success');
}
function parBotaoDesfazer() {
  const op = parLixeira().slice(-1)[0];
  return op ? `<button class="btn btn-sm" id="btnParDesfazer" title="Excluído em ${escapeHtml(op.data)}: ${escapeHtml(op.descricao)}">${Icon('refresh', 14)} Desfazer exclusão (${op.linhas.length} linha${op.linhas.length > 1 ? 's' : ''})</button>` : '';
}

// Quantidade "A solicitar" ajustada à mão, por setor visível + código (fica
// salva no banco até virar Solicitação de Compra). '*' = todos os setores.
function parChaveAjuste(codigo) { return `${_parSetor || '*'}|${codigo}`; }
function parAjustes() { return Store.config.paradaAjustes || {}; }
function parSalvarAjuste(codigos, valor) {
  const aj = { ...parAjustes() };
  codigos.forEach(c => { if (valor === null) delete aj[parChaveAjuste(c)]; else aj[parChaveAjuste(c)] = valor; });
  Store.config = { ...Store.config, paradaAjustes: aj };
}

const PAR_STATUS_BADGE = { 'Sem SC': 'danger', 'Parcial': 'warning', 'Estoque': 'accent', 'Solicitado': 'info', 'Com SC': 'success' };
const PAR_LIMITE_DETALHADO = 400;

// ---------------------------------------------------------------- Cálculos
// SC "efetiva" de uma linha: a que veio na planilha ou, se foi solicitada
// pelo CMMS, o nº informado depois na aba Solicitações de Compra.
function parSCdaLinha(l, scMap) {
  if (l.solicitacaoId) { const s = scMap.get(l.solicitacaoId); if (s?.numeroSC) return String(s.numeroSC); }
  return '';
}
function parStatusLinha(l, scMap) {
  if (parSCdaLinha(l, scMap)) return 'Com SC';
  if (l.solicitacaoId && scMap.has(l.solicitacaoId)) return 'Solicitado';
  return 'Sem SC';
}
function parUnidadeInteira(un) { return /^(UND?|UN|PC|PÇ|PCS|PAR|JG|CJ|X)$/i.test(un || ''); }
function parArred(q, un) { return parUnidadeInteira(un) ? Math.ceil(q - 1e-9) : Math.round(q * 100) / 100; }
function parFmtQtd(q) { return (Math.round(q * 100) / 100).toLocaleString('pt-BR'); }

function parSaldoPorCodigo() {
  const m = new Map();
  Store.all('estoque').forEach(e => { if (e.codigo) m.set(e.codigo, (m.get(e.codigo) || 0) + (Number(e.qtdAtual) || 0)); });
  return m;
}

function parDados() {
  const todas = Store.all('paradaEscopo');
  const scMap = new Map(Store.all('solicitacoesCompra').map(s => [s.id, s]));
  const setores = [...new Set(todas.map(l => l.setor))].sort();
  const busca = _parBusca.trim().toLowerCase();
  const linhas = todas
    .filter(l => !_parSetor || l.setor === _parSetor)
    .map(l => ({ ...l, _sc: parSCdaLinha(l, scMap), _status: parStatusLinha(l, scMap) }));

  const saldo = parSaldoPorCodigo();
  // Estoque mínimo cadastrado na aba Estoque Mínimo (por código).
  const minimos = new Map(Store.all('estoqueMinimo').map(i => [String(i.codigo).trim().toUpperCase(), Number(i.minimo) || 0]));
  const porCodigo = new Map();
  linhas.forEach(l => {
    let g = porCodigo.get(l.codigo);
    if (!g) {
      g = { codigo: l.codigo, descricao: l.descricao, unidade: l.unidade, valorUnit: 0, porSetor: {}, total: 0, pendente: 0, solicitado: 0, comSC: 0, scs: new Set(), linhas: [], equipamentos: new Set() };
      porCodigo.set(l.codigo, g);
    }
    g.porSetor[l.setor] = (g.porSetor[l.setor] || 0) + l.qtde;
    g.total += l.qtde;
    if (l.valorUnit) g.valorUnit = l.valorUnit;
    if (l._status === 'Sem SC') g.pendente += l.qtde;
    else if (l._status === 'Solicitado') g.solicitado += l.qtde;
    else g.comSC += l.qtde;
    if (l._sc) g.scs.add(l._sc);
    if (l.equipamento) g.equipamentos.add(l.equipamento);
    g.linhas.push(l);
  });
  // Descrição de cada código = a mais usada entre TODAS as linhas dele (a planilha às vezes traz
  // o mesmo código com descrições diferentes em setores diferentes).
  const descPorCodigo = new Map();
  todas.forEach(l => {
    if (!l.descricao) return;
    const m = descPorCodigo.get(l.codigo) || new Map();
    m.set(l.descricao, (m.get(l.descricao) || 0) + 1);
    descPorCodigo.set(l.codigo, m);
  });
  porCodigo.forEach(g => {
    const cont = descPorCodigo.get(g.codigo);
    if (cont) g.descricao = [...cont].sort((a, b) => b[1] - a[1])[0][0];
    g.saldo = saldo.get(g.codigo) || 0;
    g.minimo = minimos.get(String(g.codigo).trim().toUpperCase()) || 0;
    // Só o que está ACIMA do estoque mínimo pode ser usado na parada (o mínimo é preservado).
    g.disponivel = Math.max(0, g.saldo - g.minimo);
    const base = _parDescontarSaldo ? Math.max(0, g.pendente - g.disponivel) : g.pendente;
    g.sugestaoCalc = base > 0 ? parArred(base, g.unidade) : 0;
    const aj = parAjustes()[parChaveAjuste(g.codigo)];
    g.ajustado = aj !== undefined && aj !== null;
    g.sugestao = g.ajustado ? Number(aj) : g.sugestaoCalc;
    g.valorTotal = g.total * (g.valorUnit || 0);
    g.valorPendente = g.sugestao * (g.valorUnit || 0);
    g.status = g.pendente === 0 ? (g.solicitado > 0 ? 'Solicitado' : 'Com SC')
      : g.sugestao <= 0 ? 'Estoque'   // o que falta é coberto pelo saldo do estoque (acima do mínimo) — nada a comprar
      : (g.pendente < g.total - 1e-9 ? 'Parcial' : 'Sem SC');
  });
  // Linhas sem SC de um código atendido pelo estoque também aparecem como "Estoque".
  linhas.forEach(l => { if (l._status === 'Sem SC' && porCodigo.get(l.codigo)?.status === 'Estoque') l._status = 'Estoque'; });

  let grupos = [...porCodigo.values()];
  let linhasFiltradas = linhas;
  if (busca) {
    const bate = (o) => [o.codigo, o.descricao, o.equipamento, o.tarefa, o.atividade].some(v => String(v || '').toLowerCase().includes(busca));
    grupos = grupos.filter(g => bate(g) || [...g.equipamentos].some(e => e.toLowerCase().includes(busca)));
    linhasFiltradas = linhasFiltradas.filter(bate);
  }
  if (_parStatus) {
    grupos = grupos.filter(g => g.status === _parStatus);
    linhasFiltradas = linhasFiltradas.filter(l => _parStatus === 'Parcial' ? porCodigo.get(l.codigo)?.status === 'Parcial' : l._status === _parStatus);
  }
  grupos.sort((a, b) => (b.status === 'Sem SC') - (a.status === 'Sem SC') || (b.pendente * (b.valorUnit || 0)) - (a.pendente * (a.valorUnit || 0)) || a.codigo.localeCompare(b.codigo));
  const setorCols = _parSetor ? [_parSetor] : setores;
  grupos = parAplicarColunas(grupos, 'consolidado', setorCols);
  linhasFiltradas = parAplicarColunas(linhasFiltradas, 'detalhado', setorCols);

  const todosGrupos = [...porCodigo.values()];
  const kpi = {
    codigos: todosGrupos.length,
    linhas: linhas.length,
    valorTotal: todosGrupos.reduce((s, g) => s + g.valorTotal, 0),
    valorPendente: todosGrupos.reduce((s, g) => s + g.valorPendente, 0),
    pendentes: todosGrupos.filter(g => g.status === 'Sem SC' || g.status === 'Parcial').length,
    solicitados: todosGrupos.filter(g => g.status === 'Solicitado').length,
    estoque: todosGrupos.filter(g => g.status === 'Estoque').length,
    comSC: todosGrupos.filter(g => g.status === 'Com SC').length,
  };
  return { todas, setores, grupos, linhasFiltradas, porCodigo, kpi };
}

// ------------------------------------------------------------------ Render
function renderPaneParada() {
  const d = parDados();
  const cfg = Store.config.paradaImport || null;
  const codigosValidos = new Set(d.grupos.filter(g => g.sugestao > 0).map(g => g.codigo));
  _parSelecionados.forEach(c => { if (!d.porCodigo.has(c)) _parSelecionados.delete(c); });

  if (!d.todas.length) {
    return `
      <div class="card" style="text-align:center;padding:36px 20px;">
        <div style="color:var(--text-muted);margin-bottom:10px;">${Icon('package', 34)}</div>
        <h3 style="margin:0 0 6px;">Nenhum escopo de parada importado</h3>
        <p class="text-muted" style="font-size:13px;max-width:560px;margin:0 auto 16px;">
          Importe a planilha da parada (abas <strong>ESCOPO P01</strong>, <strong>ESCOPO P02</strong>, <strong>ESCOPO DES</strong>...).
          Os materiais de todos os setores são somados por código, cruzados com o saldo do estoque e ficam prontos para virar Solicitação de Compra.
        </p>
        <button class="btn btn-primary" id="btnParImportar">${Icon('upload', 15)} Importar escopo da parada</button>
        <button class="btn" id="btnParAdicionar">${Icon('plus', 15)} Adicionar material manualmente</button>
        ${parBotaoDesfazer()}
      </div>`;
  }

  const chip = (val, label, ativo, attr) => `<button type="button" class="btn btn-sm ${ativo ? 'btn-primary' : ''}" ${attr}="${escapeHtml(val)}">${label}</button>`;
  const setorCols = _parSetor ? [_parSetor] : d.setores;
  const nSel = _parSelecionados.size;

  const kpiCard = (label, valor, sub, cor, filtro) => `
    <div class="kpi-card" ${filtro !== undefined ? `data-par-kpi="${filtro}" title="Clique para filtrar" style="cursor:pointer;${_parStatus === filtro && filtro ? 'outline:2px solid var(--accent);' : ''}"` : ''}><div class="kpi-label">${label}</div>
      <div class="kpi-value" style="font-size:22px;${cor ? `color:var(--${cor});` : ''}">${valor}</div>
      ${sub ? `<div class="text-muted" style="font-size:11.5px;margin-top:2px;">${sub}</div>` : ''}</div>`;

  return `
    <div class="flex" style="justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
      <div>
        <div class="section-title" style="margin:0;">${escapeHtml(cfg?.nome || 'Parada de Manutenção')}</div>
        <div class="text-muted" style="font-size:12px;">${cfg ? `Importado de "${escapeHtml(cfg.arquivo || '')}" em ${escapeHtml(cfg.data || '')} · ` : ''}${d.todas.length} linhas de escopo em ${d.setores.length} setor(es)</div>
      </div>
      <div class="flex" style="gap:8px;flex-wrap:wrap;">
        <button class="btn btn-sm btn-primary" id="btnParAdicionar">${Icon('plus', 14)} Adicionar material</button>
        <button class="btn btn-sm" id="btnParArvore" title="Ver o plano por equipamento da árvore de Ativos e vincular os nomes da planilha">${Icon('wrench', 14)} Plano pela árvore</button>
        <button class="btn btn-sm" id="btnParImportar">${Icon('upload', 14)} Reimportar escopo</button>
        <button class="btn btn-sm" id="btnParExportar" title="Relatório do que está sendo pedido por planta e por equipamento — Excel ou PDF">${Icon('download', 14)} Relatório</button>
        ${parBotaoPedidos()}
        ${parBotaoDesfazer()}
        <button class="btn btn-sm btn-danger" id="btnParExcluirSel" ${nSel ? '' : 'disabled'} title="Exclui do escopo os códigos marcados na tabela">${Icon('trash', 14)} Excluir selecionados${nSel ? ` (${nSel})` : ''}</button>
        <button class="btn btn-accent" id="btnParSolicitar" ${nSel ? '' : 'disabled'}>${Icon('mail', 15)} Solicitar Compra${nSel ? ` (${nSel})` : ''}</button>
      </div>
    </div>

    <div class="grid grid-4" style="margin-bottom:16px;">
      ${kpiCard('Códigos únicos', d.kpi.codigos, `${d.kpi.linhas} linhas no escopo${_parSetor ? ` de ${escapeHtml(_parSetor)}` : ''}`)}
      ${kpiCard('Sem SC / parcial', d.kpi.pendentes, `${App.fmtMoney(d.kpi.valorPendente)} a solicitar`, d.kpi.pendentes ? 'danger' : 'success', 'Sem SC')}
      ${kpiCard('Solicitados / Estoque', `${d.kpi.solicitados}<span style="font-size:14px;color:var(--text-muted);font-weight:normal;"> + ${d.kpi.estoque} estoque</span>`, `${d.kpi.solicitados} aguardando nº da SC · ${d.kpi.estoque} atendido(s) pelo estoque`, 'info', 'Solicitado')}
      ${kpiCard('Com SC', d.kpi.comSC, `valor total do escopo ${App.fmtMoney(d.kpi.valorTotal)}`, 'success', 'Com SC')}
    </div>

    <div class="flex" style="gap:14px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
      <div class="flex" style="gap:4px;flex-wrap:wrap;">
        ${chip('', 'Todos os setores', !_parSetor, 'data-par-setor')}
        ${d.setores.map(s => chip(s, escapeHtml(s), _parSetor === s, 'data-par-setor')).join('')}
      </div>
      <div class="flex" style="gap:4px;">
        ${chip('consolidado', 'Consolidado por código', _parModo === 'consolidado', 'data-par-modo')}
        ${chip('detalhado', 'Detalhado por equipamento', _parModo === 'detalhado', 'data-par-modo')}
      </div>
    </div>
    <div class="flex" style="gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:14px;">
      <div class="field" style="position:relative;width:320px;max-width:100%;margin:0;">
        <span style="position:absolute;left:11px;top:50%;transform:translateY(-50%);color:var(--text-muted);display:flex;">${Icon('search', 14)}</span>
        <input id="parBusca" placeholder="Buscar código, material, equipamento..." value="${escapeHtml(_parBusca)}"
          style="width:100%;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:8px 12px 8px 34px;color:var(--text);font-size:13px;box-sizing:border-box;">
      </div>
      <select id="parStatus" style="background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:8px 10px;color:var(--text);font-size:13px;">
        <option value="">Todos os status</option>
        ${Object.keys(PAR_STATUS_BADGE).map(s => `<option ${_parStatus === s ? 'selected' : ''}>${s}</option>`).join('')}
      </select>
      ${_parModo === 'consolidado' ? `<label class="flex" style="gap:6px;align-items:center;font-size:12.5px;cursor:pointer;">
        <input type="checkbox" id="parDescontar" ${_parDescontarSaldo ? 'checked' : ''}> Descontar saldo do estoque (mantendo o mínimo)
      </label>` : ''}
    </div>

    ${_parModo === 'consolidado' ? `
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th style="width:34px;"><input type="checkbox" id="parSelAll" ${codigosValidos.size && [...codigosValidos].every(c => _parSelecionados.has(c)) ? 'checked' : ''} title="Marcar todos com quantidade a solicitar"></th>
          ${parTh('codigo', 'Código')}${parTh('descricao', 'Material', false, 'O filtro também procura no nome dos equipamentos')}${parTh('unidade', 'UN')}
          ${setorCols.map(s => parTh('setor:' + s, escapeHtml(s), true)).join('')}
          ${parTh('total', 'Necessidade', true, 'Soma da quantidade necessária na parada (todos os setores visíveis)')}
          ${parTh('saldo', 'Saldo Est.', true)}
          ${parTh('minimo', 'Mínimo', true, 'Estoque mínimo do item (aba Estoque Mínimo)')}
          ${parTh('sugestao', 'A solicitar', true, 'Quantidade ainda sem SC' + (_parDescontarSaldo ? ', descontando o saldo em estoque acima do mínimo' : '') + ' (arredondada para cima em unidades inteiras)')}
          ${parTh('valorUnit', 'Valor Unit.', true)}
          ${parTh('valorPendente', 'Valor a solicitar', true)}
          ${parTh('sc', 'SC')}${parTh('status', 'Status')}
        </tr>
        </thead>
        <tbody>
          ${d.grupos.map(g => {
            const podeSel = g.sugestao > 0;
            const aberto = _parAbertos.has(g.codigo);
            const nCols = setorCols.length + 12;
            const sel = _parSelecionados.has(g.codigo);
            return `
            <tr class="${sel ? 'row-selected' : ''}">
              <td>${podeSel ? `<input type="checkbox" class="par-check" data-par-codigo="${escapeHtml(g.codigo)}" ${sel ? 'checked' : ''}>` : ''}</td>
              <td class="cell-tag">${escapeHtml(g.codigo)}</td>
              <td><strong>${escapeHtml(g.descricao)}</strong>
                <button type="button" class="btn btn-sm" data-par-abrir="${escapeHtml(g.codigo)}" style="margin-top:4px;padding:2px 8px;font-size:11px;" title="Ver para quais equipamentos vai este material">
                  ${aberto ? '▾' : '▸'} ${g.equipamentos.size} equipamento(s) · ${g.linhas.length} linha(s)</button></td>
              <td>${escapeHtml(g.unidade)}</td>
              ${setorCols.map(s => `<td style="text-align:right;">${g.porSetor[s] ? parFmtQtd(g.porSetor[s]) : '<span class="text-muted">—</span>'}</td>`).join('')}
              <td style="text-align:right;"><strong>${parFmtQtd(g.total)}</strong></td>
              <td style="text-align:right;">${g.saldo > 0 ? `<span class="badge badge-success">${parFmtQtd(g.saldo)}</span>` : '<span class="text-muted">0</span>'}</td>
              <td style="text-align:right;">${g.minimo ? `<span title="Estoque mínimo — saldo ${g.saldo < g.minimo ? 'ABAIXO' : 'acima'} do mínimo" style="color:var(--${g.saldo < g.minimo ? 'danger' : 'text'});">${parFmtQtd(g.minimo)}</span>` : '<span class="text-muted">—</span>'}</td>
              <td style="text-align:right;white-space:nowrap;">
                <input type="number" min="0" step="any" class="par-qtd-input" data-par-qtd="${escapeHtml(g.codigo)}" value="${g.sugestao || ''}" placeholder="0"
                  title="Quantidade a pedir — pode alterar. Calculado: ${parFmtQtd(g.sugestaoCalc)}"
                  style="width:84px;text-align:right;background:var(--surface-2);border:1px solid ${g.ajustado ? 'var(--warning)' : 'var(--border)'};border-radius:6px;padding:5px 7px;color:${g.sugestao > 0 ? 'var(--danger)' : 'var(--text)'};font-weight:700;font-size:13px;">
                ${g.ajustado ? `<div style="font-size:10.5px;margin-top:2px;"><span class="text-muted">calc. ${parFmtQtd(g.sugestaoCalc)}</span> <a href="#" data-par-reset="${escapeHtml(g.codigo)}" title="Voltar para a quantidade calculada">↺</a></div>` : ''}
              </td>
              <td style="text-align:right;">${g.valorUnit ? App.fmtMoney(g.valorUnit) : '—'}</td>
              <td style="text-align:right;">${g.valorPendente ? App.fmtMoney(g.valorPendente) : '—'}</td>
              <td class="cell-tag" style="white-space:nowrap;">${[...g.scs].map(escapeHtml).join(', ') || '—'}</td>
              <td>${parBadgeStatus(g.status, g.codigo)}</td>
            </tr>
            ${aberto ? `<tr><td></td><td colspan="${nCols - 1}" style="background:var(--surface-2);padding:10px 14px;">
              <table style="width:100%;font-size:12.5px;">
                <thead><tr><th>Setor</th><th>Equipamento</th><th>Item</th><th>Atividade / Tarefa</th><th style="text-align:right;">Qtde</th><th>SC</th><th>Status</th><th></th></tr></thead>
                <tbody>${[...g.linhas].sort((a, b) => a.setor.localeCompare(b.setor) || String(a.item).localeCompare(String(b.item), 'pt-BR', { numeric: true })).map(l => `
                  <tr>
                    <td class="cell-tag">${escapeHtml(l.setor)}</td>
                    <td><strong>${escapeHtml(l.equipamento || '—')}</strong></td>
                    <td>${escapeHtml(l.item || '')}</td>
                    <td>${escapeHtml(l.atividade || '')}${l.tarefa && l.tarefa !== l.atividade ? `<div class="text-muted" style="font-size:11px;">${escapeHtml(l.tarefa)}</div>` : ''}</td>
                    <td style="text-align:right;">${parFmtQtd(l.qtde)} ${escapeHtml(l.unidade)}</td>
                    <td class="cell-tag">${escapeHtml(l._sc || '—')}</td>
                    <td>${parBadgeStatus(l._status, l.codigo)}</td>
                    <td style="white-space:nowrap;">${l.manual ? '<span class="badge badge-accent" title="Adicionado manualmente" style="margin-right:4px;">manual</span>' : ''}<button class="btn btn-sm" data-par-edit="${l.id}" title="Editar">${Icon('edit', 12)}</button> <button class="btn btn-sm btn-danger" data-par-del="${l.id}" title="Excluir linha">${Icon('trash', 12)}</button></td>
                  </tr>`).join('')}</tbody>
              </table></td></tr>` : ''}`;
          }).join('') || `<tr><td colspan="${setorCols.length + 12}"><div class="empty">${Icon('search', 26)}<span>Nenhum material corresponde aos filtros.</span></div></td></tr>`}
        </tbody>
      </table>
    </div>` : `
    <div class="table-wrap">
      <table>
        <thead><tr>
          ${parTh('setor', 'Setor')}${parTh('equipamento', 'Equipamento')}${parTh('item', 'Item')}${parTh('tarefa', 'Tarefa')}
          ${parTh('qtde', 'Qtde', true)}${parTh('unidade', 'UN')}${parTh('codigo', 'Código')}${parTh('descricao', 'Material')}
          ${parTh('valor', 'Valor Total', true)}${parTh('sc', 'SC')}${parTh('status', 'Status')}<th></th>
        </tr>
        </thead>
        <tbody>
          ${d.linhasFiltradas.slice(0, PAR_LIMITE_DETALHADO).map(l => `
            <tr>
              <td class="cell-tag">${escapeHtml(l.setor)}</td>
              <td>${escapeHtml(l.equipamento || '—')}</td>
              <td>${escapeHtml(l.item || '')}</td>
              <td>${escapeHtml(l.tarefa || l.atividade || '—')}</td>
              <td style="text-align:right;">${parFmtQtd(l.qtde)}</td>
              <td>${escapeHtml(l.unidade)}</td>
              <td class="cell-tag">${escapeHtml(l.codigo)}</td>
              <td><strong>${escapeHtml(l.descricao)}</strong></td>
              <td style="text-align:right;">${l.valorUnit ? App.fmtMoney(l.qtde * l.valorUnit) : '—'}</td>
              <td class="cell-tag">${escapeHtml(l._sc || '—')}</td>
              <td>${parBadgeStatus(l._status, l.codigo)}</td>
              <td style="white-space:nowrap;">${l.manual ? '<span class="badge badge-accent" title="Adicionado manualmente" style="margin-right:4px;">manual</span>' : ''}<button class="btn btn-sm" data-par-edit="${l.id}" title="Editar">${Icon('edit', 12)}</button> <button class="btn btn-sm btn-danger" data-par-del="${l.id}" title="Excluir linha">${Icon('trash', 12)}</button></td>
            </tr>`).join('') || `<tr><td colspan="12"><div class="empty">${Icon('search', 26)}<span>Nenhuma linha corresponde aos filtros.</span></div></td></tr>`}
        </tbody>
      </table>
    </div>
    ${d.linhasFiltradas.length > PAR_LIMITE_DETALHADO ? `<div class="text-muted" style="font-size:12px;margin-top:8px;">Mostrando ${PAR_LIMITE_DETALHADO} de ${d.linhasFiltradas.length} linhas — filtre por setor ou busque para ver o restante.</div>` : ''}`}
    <div style="margin-top:22px;text-align:right;">
      <button class="btn btn-sm" id="btnParLimpar" style="color:var(--danger);" title="Apaga TODAS as linhas do escopo, de todos os setores">${Icon('trash', 12)} Apagar o escopo inteiro…</button>
    </div>
  `;
}

// ------------------------------------------------- Pedidos já feitos (SCs)
// SCs registradas a partir da aba Parada = as que têm alguma linha do escopo apontando para elas.
function parPedidos() {
  const porSC = new Map();
  Store.all('paradaEscopo').forEach(l => {
    if (!l.solicitacaoId) return;
    if (!porSC.has(l.solicitacaoId)) porSC.set(l.solicitacaoId, new Set());
    porSC.get(l.solicitacaoId).add(l.codigo);
  });
  return [...porSC].map(([id, codigos]) => ({ sc: Store.get('solicitacoesCompra', id), codigos }))
    .filter(x => x.sc)
    .sort((a, b) => (b.sc.criadoEm || 0) - (a.sc.criadoEm || 0));
}
function parBotaoPedidos() {
  const n = parPedidos().length;
  return n ? `<button class="btn btn-sm" id="btnParPedidos" title="Ver, desfazer ou refazer o que já foi solicitado">${Icon('clipboard', 14)} Pedidos feitos (${n})</button>` : '';
}
function parBadgeStatus(st, codigo) {
  const clicavel = st !== 'Sem SC';
  return `<span class="badge badge-${PAR_STATUS_BADGE[st]}"${clicavel ? ` data-par-pedido="${escapeHtml(codigo)}" style="cursor:pointer;" title="Ver a solicitação / desfazer"` : ''}>${st}${clicavel ? ' ›' : ''}</span>`;
}
// Desfaz o pedido de um código (ou de todos os códigos) de uma SC: as linhas voltam a "Sem SC",
// o item sai do registro da SC e, se a SC ficar vazia, o registro é excluído.
function parDesfazerPedido(scId, codigos) {
  const set = new Set(codigos);
  Store.all('paradaEscopo').forEach(l => { if (l.solicitacaoId === scId && set.has(l.codigo)) delete l.solicitacaoId; });
  const sc = Store.get('solicitacoesCompra', scId);
  if (sc) {
    sc.itens = (sc.itens || []).filter(i => !set.has(i.codigo));
    if (!sc.itens.length) { Store.remove('solicitacoesCompra', scId); return; }
  }
  Store.persist();
}
function abrirPedidosParada(codigoFiltro) {
  const body = document.createElement('div');
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;gap:8px;justify-content:space-between;width:100%;';
  App.openModal({ title: codigoFiltro ? `Pedidos do material ${codigoFiltro}` : 'Pedidos feitos pela aba Parada', body, footer, size: 'lg' });
  let confirmando = '';
  function desenhar() {
    const lista = parPedidos().filter(p => !codigoFiltro || p.codigos.has(codigoFiltro));
    footer.innerHTML = `<span>${codigoFiltro ? '<button class="btn" id="ppedTodos">Ver todos os pedidos</button>' : ''}</span><button class="btn btn-primary" id="ppedFechar">Fechar</button>`;
    body.innerHTML = `
      <p class="text-muted" style="font-size:12.5px;margin:0 0 12px;">
        <strong>Desfazer</strong> volta o material para <strong>Sem SC</strong> (pronto para pedir de novo) e tira o item do registro da SC.
        Se a SC ficar sem itens, o registro é excluído. O e-mail que já foi enviado <strong>não</strong> é cancelado — avise Compras se precisar.
      </p>
      ${lista.map(({ sc, codigos }) => {
        const itens = (sc.itens || []).filter(i => codigos.has(i.codigo) && (!codigoFiltro || i.codigo === codigoFiltro));
        const kSC = 'sc:' + sc.id;
        return `<div class="card" style="margin-bottom:12px;padding:12px 14px;">
          <div class="flex" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
            <div><strong>${sc.numeroSC ? 'SC nº ' + escapeHtml(sc.numeroSC) : 'Aguardando nº da SC'}</strong>
              <span class="text-muted" style="font-size:12px;"> · ${escapeHtml(App.fmtDate ? App.fmtDate(sc.data) : sc.data || '')}${sc.solicitante ? ' · ' + escapeHtml(sc.solicitante) : ''}${sc.descricaoServico ? ' · ' + escapeHtml(sc.descricaoServico) : ''} · ${(sc.itens || []).length} item(ns) na SC</span></div>
            ${codigoFiltro ? '' : `<button class="btn btn-sm btn-danger" data-pped-sc="${sc.id}">${confirmando === kSC ? 'Confirmar? desfazer a SC inteira' : 'Desfazer a SC inteira'}</button>`}
          </div>
          <table style="width:100%;font-size:12.5px;"><thead><tr><th>Código</th><th>Material</th><th style="text-align:right;">Qtde pedida</th><th>UN</th><th></th></tr></thead><tbody>
            ${itens.map(i => { const k = sc.id + '|' + i.codigo; return `<tr>
              <td class="cell-tag">${escapeHtml(i.codigo)}</td><td>${escapeHtml(i.descricao || '')}</td>
              <td style="text-align:right;"><strong>${parFmtQtd(i.qtde)}</strong></td><td>${escapeHtml(i.unidade || '')}</td>
              <td style="text-align:right;"><button class="btn btn-sm" data-pped-item="${escapeHtml(k)}" style="${confirmando === k ? 'color:var(--danger);border-color:var(--danger);' : ''}">${confirmando === k ? 'Confirmar?' : '↺ Desfazer'}</button></td>
            </tr>`; }).join('')}
          </tbody></table>
        </div>`;
      }).join('') || `<div class="empty">${Icon('package', 26)}<span>Nenhum pedido feito pela aba Parada${codigoFiltro ? ' para este material' : ''}.</span></div>`}`;
    renderIcons(body);
    body.querySelectorAll('[data-pped-item]').forEach(b => b.addEventListener('click', () => {
      const k = b.dataset.ppedItem;
      if (confirmando !== k) { confirmando = k; desenhar(); return; }
      confirmando = '';
      const [scId, cod] = k.split('|');
      parDesfazerPedido(scId, [cod]);
      App.toast(`${cod} voltou para "Sem SC" — já pode pedir de novo.`, 'success');
      desenhar();
    }));
    body.querySelectorAll('[data-pped-sc]').forEach(b => b.addEventListener('click', () => {
      const k = 'sc:' + b.dataset.ppedSc;
      if (confirmando !== k) { confirmando = k; desenhar(); return; }
      confirmando = '';
      const p = parPedidos().find(x => x.sc.id === b.dataset.ppedSc);
      if (p) parDesfazerPedido(p.sc.id, [...p.codigos]);
      App.toast('Solicitação desfeita — os materiais voltaram para "Sem SC".', 'success');
      desenhar();
    }));
    footer.querySelector('#ppedFechar').onclick = App.closeModal;
    footer.querySelector('#ppedTodos')?.addEventListener('click', () => { codigoFiltro = ''; desenhar(); });
  }
  desenhar();
}

// ----------------------------------------------------------------- Eventos
function ligarEventosParada() {
  const rerender = () => App.navigate('estoque', true);
  document.getElementById('btnParImportar')?.addEventListener('click', abrirImportParada);
  document.getElementById('btnParAdicionar')?.addEventListener('click', () => abrirFormMaterialParada());
  document.getElementById('btnParArvore')?.addEventListener('click', () => abrirPlanoParadaPasta(null));
  document.querySelectorAll('[data-par-edit]').forEach(b => b.addEventListener('click', () => abrirFormMaterialParada(b.dataset.parEdit)));
  document.querySelectorAll('[data-par-del]').forEach(b => b.addEventListener('click', () => {
    const l = Store.get('paradaEscopo', b.dataset.parDel);
    if (!l) return;
    App.confirmAction(`Excluir a linha ${escapeHtml(l.codigo)} — ${escapeHtml(l.equipamento || l.setor)}?`, () => {
      parGuardarLixeira([l], `linha ${l.codigo}`);
      Store.remove('paradaEscopo', l.id);
      App.toast('Linha excluída.', 'success');
    });
  }));
  document.getElementById('btnParExportar')?.addEventListener('click', abrirRelatorioParada);
  document.getElementById('btnParDesfazer')?.addEventListener('click', parRestaurarLixeira);
  document.getElementById('btnParPedidos')?.addEventListener('click', () => abrirPedidosParada());
  document.querySelectorAll('[data-par-pedido]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); abrirPedidosParada(b.dataset.parPedido); }));
  document.querySelectorAll('[data-par-kpi]').forEach(c => c.addEventListener('click', () => { _parStatus = _parStatus === c.dataset.parKpi ? '' : c.dataset.parKpi; rerender(); }));
  document.getElementById('btnParExcluirSel')?.addEventListener('click', () => {
    const d = parDados();
    const codigos = [..._parSelecionados].filter(c => d.porCodigo.has(c));
    const linhas = codigos.flatMap(c => d.porCodigo.get(c).linhas);
    if (!linhas.length) return;
    const onde = _parSetor ? `do setor <strong>${escapeHtml(_parSetor)}</strong>` : 'de <strong>todos os setores</strong>';
    App.confirmAction(`Excluir <strong>${codigos.length} código(s)</strong> (${linhas.length} linha(s)) ${onde}?<br><span class="text-muted" style="font-size:12px;">Dá para desfazer pelo botão "Desfazer exclusão".</span>`, () => {
      parGuardarLixeira(linhas, `${codigos.length} código(s) selecionado(s)`);
      parSalvarAjuste(codigos, null);
      Store.removerEmLote('paradaEscopo', linhas.map(l => l.id));
      codigos.forEach(c => _parSelecionados.delete(c));
      App.toast(`${linhas.length} linha(s) excluída(s).`, 'success');
    });
  });
  document.getElementById('btnParLimpar')?.addEventListener('click', () => {
    const total = Store.all('paradaEscopo').length;
    App.openModal({
      title: 'Apagar o escopo inteiro',
      body: `<p>Isso apaga <strong>todas as ${total} linhas</strong> do escopo, de <strong>todos os setores</strong>, para todos os usuários.</p>
        <p class="text-muted" style="font-size:12.5px;">Para excluir só alguns materiais, marque-os na tabela e use <strong>Excluir selecionados</strong>.</p>
        <div class="field"><label>Digite <strong>APAGAR</strong> para confirmar</label><input id="parConfApagar" autocomplete="off"></div>`,
      footer: `<button class="btn" id="parApagarCancel">Cancelar</button><button class="btn btn-danger" id="parApagarOk" disabled>Apagar tudo</button>`,
    });
    const inp = document.getElementById('parConfApagar'), ok = document.getElementById('parApagarOk');
    inp.focus();
    inp.addEventListener('input', () => { ok.disabled = inp.value.trim().toUpperCase() !== 'APAGAR'; });
    document.getElementById('parApagarCancel').onclick = App.closeModal;
    ok.onclick = () => {
      parGuardarLixeira(Store.all('paradaEscopo'), 'escopo inteiro', { paradaImport: Store.config.paradaImport || null });
      Store.config = { ...Store.config, paradaImport: null };
      Store.removerEmLote('paradaEscopo', Store.all('paradaEscopo').map(l => l.id));
      _parSelecionados.clear();
      App.closeModal();
      App.toast('Escopo da parada apagado — use "Desfazer exclusão" se foi engano.', 'success');
    };
  });
  document.querySelectorAll('[data-par-setor]').forEach(b => b.addEventListener('click', () => { _parSetor = b.dataset.parSetor; _parSelecionados.clear(); rerender(); }));
  document.querySelectorAll('[data-par-modo]').forEach(b => b.addEventListener('click', () => { _parModo = b.dataset.parModo; rerender(); }));
  document.getElementById('parStatus')?.addEventListener('change', e => { _parStatus = e.target.value; rerender(); });
  document.querySelectorAll('[data-par-sort]').forEach(btn => btn.addEventListener('click', e => { e.stopPropagation(); parMenuClassificar(btn, rerender); }));
  document.getElementById('parDescontar')?.addEventListener('change', e => { _parDescontarSaldo = e.target.checked; rerender(); });
  document.getElementById('parBusca')?.addEventListener('input', e => {
    _parBusca = e.target.value;
    clearTimeout(_parBuscaTimer);
    _parBuscaTimer = setTimeout(() => {
      rerender();
      const inp = document.getElementById('parBusca');
      if (inp) { inp.focus(); inp.selectionStart = inp.selectionEnd = inp.value.length; }
    }, 400);
  });
  const atualizarBotao = () => {
    const btn = document.getElementById('btnParSolicitar');
    if (!btn) return;
    const n = _parSelecionados.size;
    btn.disabled = !n;
    btn.innerHTML = `${Icon('mail', 15)} Solicitar Compra${n ? ` (${n})` : ''}`;
    const del = document.getElementById('btnParExcluirSel');
    if (del) { del.disabled = !n; del.innerHTML = `${Icon('trash', 14)} Excluir selecionados${n ? ` (${n})` : ''}`; }
  };
  document.querySelectorAll('.par-check').forEach(cb => cb.addEventListener('change', e => {
    const c = e.target.dataset.parCodigo;
    if (e.target.checked) _parSelecionados.add(c); else _parSelecionados.delete(c);
    e.target.closest('tr').classList.toggle('row-selected', e.target.checked);
    atualizarBotao();
  }));
  document.getElementById('parSelAll')?.addEventListener('change', e => {
    document.querySelectorAll('.par-check').forEach(cb => {
      cb.checked = e.target.checked;
      if (e.target.checked) _parSelecionados.add(cb.dataset.parCodigo); else _parSelecionados.delete(cb.dataset.parCodigo);
      cb.closest('tr').classList.toggle('row-selected', e.target.checked);
    });
    atualizarBotao();
  });
  document.querySelectorAll('[data-par-abrir]').forEach(b => b.addEventListener('click', () => {
    const c = b.dataset.parAbrir;
    if (_parAbertos.has(c)) _parAbertos.delete(c); else _parAbertos.add(c);
    rerender();
  }));
  document.querySelectorAll('.par-qtd-input').forEach(inp => inp.addEventListener('change', e => {
    const c = e.target.dataset.parQtd;
    const v = e.target.value.trim() === '' ? 0 : Number(e.target.value.replace(',', '.'));
    if (!(v >= 0)) { App.toast('Quantidade inválida.', 'danger'); return; }
    if (v > 0) _parSelecionados.add(c); else _parSelecionados.delete(c);
    parSalvarAjuste([c], v); // o setter do config persiste e redesenha
  }));
  document.querySelectorAll('[data-par-reset]').forEach(a => a.addEventListener('click', e => {
    e.preventDefault();
    parSalvarAjuste([a.dataset.parReset], null);
  }));
  document.getElementById('btnParSolicitar')?.addEventListener('click', solicitarCompraParada);
}

// ------------------------------------------------------ Solicitar Compra
function solicitarCompraParada() {
  const d = parDados();
  const grupos = [..._parSelecionados].map(c => d.porCodigo.get(c)).filter(g => g && g.sugestao > 0);
  if (!grupos.length) { App.toast('Nenhum material com quantidade pendente selecionado.', 'danger'); return; }
  const linhas = grupos.map(g => ({
    id: g.codigo, codigo: g.codigo, descricao: g.descricao, unidade: (g.unidade || 'UND').toUpperCase(), qtde: String(g.sugestao),
    // detalhamento mostrado no e-mail exclusivo da parada
    necessidade: g.pendente, saldo: g.saldo, minimo: g.minimo, disponivel: _parDescontarSaldo ? g.disponivel : 0,
  }));
  abrirModalSolicitacaoCompra([], {
    linhasPreparadas: linhas,
    tipoInicial: 'Parada de Manutenção',
    emailParada: { titulo: Store.config.paradaTitulo || 'Parada de Manutenção 2027', descontaSaldo: _parDescontarSaldo },
    aoConcluir: (codigos) => codigos.forEach(c => _parSelecionados.delete(c)),
    aoRegistrar: (sc, codigos) => {
      // Marca como "Solicitado" as linhas pendentes desses códigos no(s) setor(es) visível(is).
      const set = new Set(codigos);
      const scMap = new Map(Store.all('solicitacoesCompra').map(s => [s.id, s]));
      Store.all('paradaEscopo').forEach(l => {
        if (set.has(l.codigo) && (!_parSetor || l.setor === _parSetor) && parStatusLinha(l, scMap) === 'Sem SC') l.solicitacaoId = sc.id;
      });
      const aj = { ...parAjustes() };
      codigos.forEach(c => delete aj[parChaveAjuste(c)]); // ajuste manual já virou solicitação
      Store.config = { ...Store.config, paradaAjustes: aj }; // persiste
    },
  });
}

// Nome da pasta da árvore de Ativos → setor usado no escopo da parada.
// "PLANTA 04" → P04 · "DESCARGA" → DES · outras pastas ficam com o próprio nome.
function parSetorDaPasta(nome) {
  const n = String(nome || '').trim().toUpperCase();
  const m = n.match(/PLANTA\s*0*(\d+)/);
  if (m) return 'P' + m[1].padStart(2, '0');
  if (/^DESCARGA/.test(n)) return 'DES';
  return n;
}

// --------------------------------------------------- Adicionar / editar manual
// Mesmos campos da planilha. Setor livre (ex.: "P04" cria uma planta nova).
// O código busca descrição/UN/valor primeiro no próprio escopo e depois no Estoque.
function abrirFormMaterialParada(id) {
  const atual = id ? Store.get('paradaEscopo', id) : null;
  const escopo = Store.all('paradaEscopo');
  const setores = [...new Set(escopo.map(l => l.setor))].sort();
  const equips = [...new Set(escopo.map(l => l.equipamento).filter(Boolean))].sort();
  const catalogo = new Map();
  Store.all('estoque').forEach(e => { if (e.codigo && !catalogo.has(e.codigo)) catalogo.set(e.codigo, { descricao: e.descricao, unidade: (e.unidade || 'UND').toUpperCase(), valorUnit: e.custoUnitario || 0 }); });
  escopo.forEach(l => catalogo.set(l.codigo, { descricao: l.descricao, unidade: l.unidade, valorUnit: l.valorUnit || catalogo.get(l.codigo)?.valorUnit || 0 }));
  const ult = abrirFormMaterialParada._ultimo || {};
  const v = atual || { setor: _parSetor || ult.setor || '', equipamento: ult.equipamento || '', item: ult.item || '', atividade: ult.atividade || '', ativoId: ult.ativoId || '' };
  const campo = (idc, label, val, extra = '') => `<div class="field ${extra}"><label>${label}</label><input id="${idc}" value="${escapeHtml(val ?? '')}" ${idc === 'pmSetor' ? 'list="pmSetores"' : idc === 'pmEquip' ? 'list="pmEquips"' : idc === 'pmCodigo' ? 'list="pmCodigos"' : ''}></div>`;

  const body = document.createElement('div');
  body.innerHTML = `
    <datalist id="pmSetores">${setores.map(s => `<option value="${escapeHtml(s)}">`).join('')}</datalist>
    <datalist id="pmEquips">${equips.map(s => `<option value="${escapeHtml(s)}">`).join('')}</datalist>
    <datalist id="pmCodigos">${[...catalogo.entries()].slice(0, 5000).map(([c, x]) => `<option value="${escapeHtml(c)}">${escapeHtml(x.descricao || '')}</option>`).join('')}</datalist>
    <div class="section-title" style="margin:0 0 6px;">Equipamento — árvore de Ativos</div>
    <div style="border:1px solid var(--border);border-radius:8px;margin-bottom:14px;">
      <div style="padding:8px;border-bottom:1px solid var(--border-soft);">
        <input id="pmArvBusca" placeholder="Buscar equipamento ou TAG na árvore..." style="width:100%;background:var(--surface-2);border:1px solid var(--border);border-radius:6px;padding:7px 10px;color:var(--text);font-size:13px;box-sizing:border-box;">
      </div>
      <div id="pmArvore" style="max-height:230px;overflow-y:auto;padding:4px 0;"></div>
    </div>
    <div class="form-grid">
      ${campo('pmSetor', 'Setor / Planta *', v.setor)}
      ${campo('pmEquip', 'Equipamento', v.equipamento)}
      ${campo('pmItem', 'Item', v.item)}
      ${campo('pmAtiv', 'Atividade principal', v.atividade)}
      ${campo('pmTarefa', 'Tarefa', v.tarefa, 'field-span-2')}
      ${campo('pmCodigo', 'Código *', v.codigo)}
      ${campo('pmDesc', 'Material *', v.descricao)}
      ${campo('pmQtde', 'Qtde *', v.qtde)}
      ${campo('pmUn', 'UN', v.unidade || 'UND')}
      ${campo('pmValor', 'Valor Unit. (R$)', v.valorUnit || '')}
    </div>
    <p class="text-muted" style="font-size:11.5px;margin:10px 0 0;">Para uma planta nova é só digitar o setor (ex.: <strong>P04</strong>). Ao digitar o código, material, UN e valor são preenchidos pelo escopo ou pelo Estoque.</p>`;
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;width:100%;flex-wrap:wrap;';
  footer.innerHTML = `<button class="btn" id="pmCancel">Cancelar</button>
    ${atual ? '' : `<button class="btn btn-accent" id="pmSalvarOutro">${Icon('plus', 14)} Salvar e adicionar outro</button>`}
    <button class="btn btn-primary" id="pmSalvar">${Icon('check', 14)} Salvar</button>`;
  App.openModal({ title: atual ? 'Editar material da parada' : 'Adicionar material à parada', body, footer, size: 'lg' });
  renderIcons();
  const $ = i => document.getElementById(i);

  // Árvore: pastas (Store.caminhoPasta) com seus ativos; clicar num ativo
  // preenche Equipamento e Setor. Pastas começam fechadas, exceto a do setor atual
  // ou quando há busca.
  const ativos = Store.all('ativos');
  const porPasta = new Map();
  ativos.forEach(a => {
    const caminho = Store.caminhoPasta(a.pastaId) || 'Sem pasta';
    if (!porPasta.has(caminho)) porPasta.set(caminho, []);
    porPasta.get(caminho).push(a);
  });
  const pastasOrdenadas = [...porPasta.keys()].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  const abertas = new Set();
  let ativoSel = v.ativoId || '';
  function desenharArvore() {
    const q = $('pmArvBusca').value.trim().toLowerCase();
    const setorAtual = $('pmSetor').value.trim().toUpperCase();
    $('pmArvore').innerHTML = pastasOrdenadas.map(caminho => {
      const nomePasta = caminho.split(' / ').pop();
      const setor = parSetorDaPasta(nomePasta);
      const lista = porPasta.get(caminho)
        .filter(a => !q || `${a.tag} ${a.nome}`.toLowerCase().includes(q) || caminho.toLowerCase().includes(q))
        .sort((a, b) => String(a.tag).localeCompare(String(b.tag), 'pt-BR', { numeric: true }));
      if (!lista.length) return '';
      const aberta = q || abertas.has(caminho) || (setorAtual && setor === setorAtual);
      return `
        <div data-pm-pasta="${escapeHtml(caminho)}" style="padding:6px 12px;cursor:pointer;font-weight:600;font-size:12.5px;display:flex;justify-content:space-between;">
          <span>${aberta ? '▾' : '▸'} 📁 ${escapeHtml(nomePasta.trim())}</span>
          <span class="text-muted" style="font-weight:400;">${escapeHtml(setor)} · ${lista.length}</span>
        </div>
        ${aberta ? lista.map(a => `
          <div data-pm-ativo="${a.id}" style="padding:5px 12px 5px 34px;cursor:pointer;font-size:12.5px;${a.id === ativoSel ? 'background:color-mix(in srgb, var(--accent) 18%, transparent);' : ''}">
            <span class="cell-tag" style="margin-right:8px;">${escapeHtml(String(a.tag || '').trim())}</span>${escapeHtml(String(a.nome || '').trim())}
          </div>`).join('') : ''}`;
    }).join('') || '<div class="text-muted" style="padding:10px 12px;font-size:12.5px;">Nenhum ativo encontrado.</div>';
    $('pmArvore').querySelectorAll('[data-pm-pasta]').forEach(el => el.addEventListener('click', () => {
      const c = el.dataset.pmPasta;
      if (abertas.has(c)) abertas.delete(c); else abertas.add(c);
      desenharArvore();
    }));
    $('pmArvore').querySelectorAll('[data-pm-ativo]').forEach(el => el.addEventListener('click', () => {
      const a = Store.get('ativos', el.dataset.pmAtivo);
      if (!a) return;
      ativoSel = a.id;
      $('pmEquip').value = String(a.nome || '').trim().toUpperCase();
      $('pmSetor').value = parSetorDaPasta(Store.caminhoPasta(a.pastaId).split(' / ').pop());
      desenharArvore();
      $('pmCodigo').focus();
    }));
  }
  $('pmArvBusca').addEventListener('input', desenharArvore);
  $('pmEquip').addEventListener('input', () => { ativoSel = ''; });
  desenharArvore();

  $('pmCodigo').addEventListener('change', () => {
    const c = $('pmCodigo').value.trim().toUpperCase();
    $('pmCodigo').value = c;
    const x = catalogo.get(c);
    if (!x) return;
    if (!$('pmDesc').value.trim() || !atual) $('pmDesc').value = x.descricao || '';
    $('pmUn').value = x.unidade || 'UND';
    if (x.valorUnit) $('pmValor').value = x.valorUnit;
  });
  $('pmCancel').onclick = App.closeModal;
  const num = s => Number(String(s).trim().replace(/\./g, (m, o, str) => str.includes(',') ? '' : '.').replace(',', '.')) || 0;
  function salvar(outro) {
    const dados = {
      setor: $('pmSetor').value.trim().toUpperCase(),
      equipamento: $('pmEquip').value.trim().toUpperCase(),
      item: $('pmItem').value.trim(),
      atividade: $('pmAtiv').value.trim(),
      tarefa: $('pmTarefa').value.trim(),
      codigo: $('pmCodigo').value.trim().toUpperCase(),
      descricao: $('pmDesc').value.trim().toUpperCase(),
      unidade: ($('pmUn').value.trim() || 'UND').toUpperCase(),
      qtde: num($('pmQtde').value),
      valorUnit: num($('pmValor').value),
      ativoId: ativoSel || '',
      ativoTag: ativoSel ? String(Store.get('ativos', ativoSel)?.tag || '').trim() : '',
    };
    if (!dados.setor || !dados.codigo || !dados.descricao || !(dados.qtde > 0)) {
      App.toast('Preencha Setor, Código, Material e uma quantidade maior que zero.', 'danger');
      return;
    }
    abrirFormMaterialParada._ultimo = { setor: dados.setor, equipamento: dados.equipamento, item: dados.item, atividade: dados.atividade, ativoId: dados.ativoId };
    if (atual) {
      // Descrição/UN/valor pertencem ao código: a alteração vale para todas as linhas dele.
      const mudouDesc = dados.descricao && dados.descricao !== atual.descricao;
      Store.all('paradaEscopo').forEach(l => {
        if (l.id !== atual.id && l.codigo === dados.codigo) {
          if (mudouDesc) l.descricao = dados.descricao;
          if (dados.unidade && dados.unidade !== atual.unidade) l.unidade = dados.unidade;
          if (dados.valorUnit && dados.valorUnit !== atual.valorUnit) l.valorUnit = dados.valorUnit;
        }
      });
      Store.update('paradaEscopo', atual.id, dados);
      const n = Store.all('paradaEscopo').filter(l => l.codigo === dados.codigo).length;
      App.toast(n > 1 && mudouDesc ? `Material atualizado — descrição aplicada às ${n} linhas do ${dados.codigo}.` : 'Material atualizado.', 'success');
      App.closeModal(); return;
    }
    Store.add('paradaEscopo', { ...dados, qtdeDesejada: dados.qtde, manual: true });
    App.toast(`${dados.codigo} adicionado em ${dados.setor}.`, 'success');
    App.closeModal();
    if (outro) abrirFormMaterialParada();
  }
  $('pmSalvar').onclick = () => salvar(false);
  $('pmSalvarOutro')?.addEventListener('click', () => salvar(true));
}

// ------------------------------------------------------------------ Import
function abrirImportParada() {
  const body = document.createElement('div');
  body.innerHTML = `
    <p class="text-muted" style="font-size:12.5px;margin:0 0 14px;">Selecione a planilha da parada. São lidas todas as abas cujo nome começa com <strong>ESCOPO</strong> — o que vem depois vira o setor (ex: "ESCOPO P01" → P01). Colunas usadas: EQUIPAMENTO, ITEM, ATIVIDADE PRINCIPAL, TAREFA, QTDE SOLICITADA (ou QTDE DESEJADA), UN, CÓDIGO, MATERIAIS UTILIZADOS e VALOR UNIT. O nº de SC da planilha não é importado — tudo começa como "Sem SC" e só muda quando for solicitado por esta aba.</p>
    <div class="form-grid">
      <div class="field field-span-2"><label>Nome da parada</label><input id="parNome" value="${escapeHtml(Store.config.paradaImport?.nome || `Parada Técnica ${new Date().getFullYear() + (new Date().getMonth() >= 9 ? 1 : 0)}`)}"></div>
      <div class="field field-span-2"><label>Planilha (.xlsx)</label><input type="file" id="parArquivo" accept=".xlsx,.xlsm,.xls"></div>
    </div>
    <p class="text-muted" style="font-size:11.5px;margin:10px 0 0;">Reimportar substitui o escopo atual (os materiais adicionados manualmente são mantidos). Linhas que já tinham sido solicitadas pelo CMMS continuam marcadas como "Solicitado".</p>
    <div id="parPreview" style="margin-top:12px;"></div>`;
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;width:100%;';
  footer.innerHTML = `<button class="btn" id="parCancel">Cancelar</button><button class="btn btn-primary" id="parOk" disabled>${Icon('check', 15)} Importar</button>`;
  App.openModal({ title: 'Importar escopo da parada', body, footer, size: 'lg' });
  renderIcons();

  let lidas = null, nomeArquivo = '';
  document.getElementById('parCancel').onclick = App.closeModal;
  document.getElementById('parArquivo').addEventListener('change', e => {
    const f = e.target.files[0];
    if (!f) return;
    nomeArquivo = f.name;
    const reader = new FileReader();
    reader.onload = evt => {
      try {
        const wb = XLSX.read(evt.target.result, { type: 'array' });
        lidas = lerEscopoParada(wb);
      } catch (err) { console.error(err); lidas = null; }
      const prev = document.getElementById('parPreview');
      if (!lidas || !lidas.linhas.length) {
        prev.innerHTML = `<div class="card" style="border-color:rgba(242,73,92,.4);color:var(--danger);font-size:13px;">Nenhuma aba "ESCOPO ..." com a coluna CÓDIGO foi encontrada nessa planilha.</div>`;
        document.getElementById('parOk').disabled = true;
        return;
      }
      const codigos = new Set(lidas.linhas.map(l => l.codigo));
      prev.innerHTML = `<div class="card" style="font-size:13px;">
        <strong>${lidas.linhas.length}</strong> linhas com código · <strong>${codigos.size}</strong> códigos únicos<br>
        ${lidas.abas.map(a => `<span class="badge badge-neutral" style="margin:6px 6px 0 0;">${escapeHtml(a.setor)}: ${a.n} linhas</span>`).join('')}
        ${lidas.semCodigo ? `<div class="text-muted" style="margin-top:8px;font-size:12px;">${lidas.semCodigo} linha(s) com material mas sem código foram ignoradas.</div>` : ''}
      </div>`;
      document.getElementById('parOk').disabled = false;
    };
    reader.readAsArrayBuffer(f);
  });
  document.getElementById('parOk').onclick = () => {
    if (!lidas) return;
    // Preserva o vínculo com Solicitações já feitas pelo CMMS.
    const chave = l => `${l.setor}|${l.codigo}|${l.equipamento}|${l.tarefa}`;
    const antigos = new Map(Store.all('paradaEscopo').filter(l => l.solicitacaoId).map(l => [chave(l), l.solicitacaoId]));
    const manuais = Store.all('paradaEscopo').filter(l => l.manual); // adicionados à mão não se perdem ao reimportar
    Store.all('paradaEscopo').splice(0);
    lidas.linhas.forEach(l => {
      const solicitacaoId = antigos.get(chave(l));
      Store.addSilent('paradaEscopo', solicitacaoId ? { ...l, solicitacaoId } : l);
    });
    manuais.forEach(l => Store.addSilent('paradaEscopo', l));
    _parSelecionados.clear(); _parSetor = '';
    App.closeModal();
    Store.config = { ...Store.config, paradaImport: {
      nome: document.getElementById('parNome')?.value.trim() || 'Parada de Manutenção',
      arquivo: nomeArquivo,
      data: new Date().toLocaleDateString('pt-BR'),
    } }; // o setter persiste e redesenha
    App.toast(`${lidas.linhas.length} linhas importadas.`, 'success');
  };
}

function lerEscopoParada(wb) {
  const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
  const num = v => typeof v === 'number' ? v : (Number(String(v).replace(/\./g, '').replace(',', '.')) || 0);
  const linhas = [], abas = [];
  let semCodigo = 0;
  wb.SheetNames.filter(n => /^ESCOPO\b/i.test(n.trim())).forEach(nome => {
    const setor = nome.trim().replace(/^ESCOPO\s*/i, '').trim() || nome;
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[nome], { header: 1, defval: '' });
    const hIdx = aoa.findIndex(r => r.some(c => norm(c) === 'CODIGO') && r.some(c => norm(c).startsWith('MATERIA')));
    if (hIdx < 0) return;
    const h = aoa[hIdx].map(norm);
    const col = (...nomes) => h.findIndex(c => nomes.some(n => c === n || c.startsWith(n)));
    const c = {
      equip: col('EQUIPAMENTO'), item: col('ITEM'), ativ: col('ATIVIDADE'), tarefa: col('TAREFA'),
      qSol: col('QTDE SOLICITADA', 'QTD SOLICITADA'), qDes: col('QTDE DESEJADA', 'QTD DESEJADA'),
      un: col('UN'), cod: col('CODIGO'), mat: col('MATERIA'), vUnit: col('VALOR UNIT'),
      sc: col('S.C', 'SC'), pc: col('P.C', 'PC'), prev: col('PREVISAO'),
    };
    const v = (r, i) => i >= 0 ? r[i] : '';
    let equip = '', item = '', ativ = '', n = 0;
    aoa.slice(hIdx + 1).forEach(r => {
      if (String(v(r, c.equip)).trim()) equip = String(v(r, c.equip)).trim();
      if (String(v(r, c.item)).trim()) item = String(v(r, c.item)).trim();
      if (String(v(r, c.ativ)).trim()) ativ = String(v(r, c.ativ)).trim();
      const codigo = String(v(r, c.cod)).trim().toUpperCase();
      const descricao = String(v(r, c.mat)).trim();
      if (!codigo) { if (descricao) semCodigo++; return; }
      const qtde = num(v(r, c.qSol)) || num(v(r, c.qDes));
      if (!qtde) return;
      linhas.push({
        setor, equipamento: equip, item, atividade: ativ, tarefa: String(v(r, c.tarefa)).trim(),
        codigo, descricao, unidade: (String(v(r, c.un)).trim() || 'UND').toUpperCase(),
        qtdeDesejada: num(v(r, c.qDes)), qtde,
        valorUnit: num(v(r, c.vUnit)),
      });
      n++;
    });
    abas.push({ setor, n });
  });
  return { linhas, abas, semCodigo };
}

// ------------------------------------------------------------------ Export

/* ==========================================================================
   Relatório: o que está sendo pedido por planta / equipamento / código
   ========================================================================== */
function abrirRelatorioParada() {
  const setores = [...new Set(Store.all('paradaEscopo').map(l => l.setor))].sort();
  const sel = 'style="width:100%;background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:8px 10px;color:var(--text);font-size:13px;"';
  App.openModal({
    title: 'Relatório da Parada',
    body: `
      <div class="grid grid-2" style="gap:12px;">
        <div class="field"><label>Planta / setor</label>
          <select id="relSetor" ${sel}><option value="">Todos os setores</option>${setores.map(x => `<option ${x === _parSetor ? 'selected' : ''}>${escapeHtml(x)}</option>`).join('')}</select></div>
        <div class="field"><label>Materiais</label>
          <select id="relStatus" ${sel}>
            <option value="">Todos do escopo</option>
            <option value="pendente">Só o que falta pedir (Sem SC)</option>
            <option value="pedido">Só o que já foi pedido (Solicitado / Com SC)</option>
          </select></div>
      </div>
      <div class="field" style="margin-top:6px;"><label>Equipamento (opcional)</label>
        <input id="relEquip" placeholder="Parte do nome — ex.: ELEVADOR" ${sel}></div>
      <label class="flex" style="gap:6px;align-items:center;font-size:12.5px;margin-top:8px;cursor:pointer;">
        <input type="checkbox" id="relSoResumo"> No PDF, só o resumo por planta e por equipamento (sem a lista de materiais)
      </label>
      <p class="text-muted" style="font-size:12px;margin:12px 0 0;">
        <strong>Excel:</strong> abas Resumo por Planta, Por Equipamento, Materiais por Equipamento e Consolidado por Código.<br>
        <strong>PDF:</strong> abre o relatório agrupado Planta → Equipamento, pronto para imprimir ou "Salvar como PDF".
      </p>`,
    footer: `<button class="btn" id="relCancel">Cancelar</button>
      <button class="btn" id="relPdf">${Icon('file', 14)} Imprimir / PDF</button>
      <button class="btn btn-primary" id="relXls">${Icon('download', 14)} Excel</button>`,
  });
  const opts = () => ({
    setor: document.getElementById('relSetor').value,
    status: document.getElementById('relStatus').value,
    equip: parNorm(document.getElementById('relEquip').value),
    soResumo: document.getElementById('relSoResumo').checked,
  });
  document.getElementById('relCancel').onclick = App.closeModal;
  document.getElementById('relXls').onclick = () => { const o = opts(); if (exportarParadaExcel(o)) App.closeModal(); };
  document.getElementById('relPdf').onclick = () => { const o = opts(); if (imprimirRelatorioParada(o)) App.closeModal(); };
}

// Monta os dados do relatório com os filtros escolhidos (independe dos filtros da tela).
function parDadosRelatorio(o) {
  o = o || {};
  const salvo = [_parSetor, _parBusca, _parStatus, _parFiltrosCol, _parOrdem];
  _parSetor = o.setor || ''; _parBusca = ''; _parStatus = ''; _parFiltrosCol = { consolidado: {}, detalhado: {} }; _parOrdem = { consolidado: null, detalhado: null };
  const d = parDados();
  [_parSetor, _parBusca, _parStatus, _parFiltrosCol, _parOrdem] = salvo;
  const idx = parIndiceAtivos(), vinc = parVinculos();
  const okStatus = l => !o.status || (o.status === 'pendente' ? l._status === 'Sem SC' : l._status !== 'Sem SC');
  const linhas = d.linhasFiltradas
    .filter(okStatus)
    .filter(l => !o.equip || parNorm(l.equipamento).includes(o.equip))
    .map(l => {
      const aid = parAtivoIdDaLinha(l, idx, vinc);
      const a = aid ? Store.get('ativos', aid) : null;
      return { ...l, _tag: a?.tag || '', _valor: Math.round(l.qtde * (l.valorUnit || 0) * 100) / 100 };
    })
    .sort((a, b) => a.setor.localeCompare(b.setor) || String(a.equipamento || '').localeCompare(String(b.equipamento || '')) || String(a.item || '').localeCompare(String(b.item || ''), 'pt-BR', { numeric: true }) || a.codigo.localeCompare(b.codigo));

  const novoResumo = () => ({ linhas: 0, codigos: new Set(), equips: new Set(), valor: 0, semSC: 0, solicitado: 0, comSC: 0, estoque: 0, scs: new Set() });
  const somar = (r, l) => {
    r.linhas++; r.codigos.add(l.codigo); r.equips.add(l.equipamento || '—'); r.valor += l._valor;
    if (l._status === 'Sem SC') r.semSC += l._valor; else if (l._status === 'Solicitado') r.solicitado += l._valor; else if (l._status === 'Estoque') r.estoque += l._valor; else r.comSC += l._valor;
    if (l._sc) r.scs.add(l._sc);
  };
  const porSetor = new Map(), porEquip = new Map(), total = novoResumo();
  linhas.forEach(l => {
    if (!porSetor.has(l.setor)) porSetor.set(l.setor, novoResumo());
    somar(porSetor.get(l.setor), l);
    const k = l.setor + '|' + (l.equipamento || '—');
    if (!porEquip.has(k)) porEquip.set(k, { ...novoResumo(), setor: l.setor, equipamento: l.equipamento || '—', tag: l._tag, itens: [] });
    const e = porEquip.get(k); somar(e, l); e.itens.push(l); if (!e.tag && l._tag) e.tag = l._tag;
    somar(total, l);
  });
  const codigosVisiveis = new Set(linhas.map(l => l.codigo));
  return { d, linhas, porSetor, porEquip, total, grupos: d.grupos.filter(g => codigosVisiveis.has(g.codigo)) };
}
function parDescricaoFiltros(o) {
  return [o.setor ? `Setor ${o.setor}` : 'Todos os setores',
    o.status === 'pendente' ? 'só o que falta pedir' : o.status === 'pedido' ? 'só o que já foi pedido' : 'todos os materiais',
    o.equip ? `equipamento contendo "${o.equip}"` : ''].filter(Boolean).join(' · ');
}

function exportarParadaExcel(o) {
  o = o || {};
  const r = parDadosRelatorio(o);
  if (!r.linhas.length) { App.toast('Nenhum material com esses filtros.', 'danger'); return false; }
  const din = v => Math.round(v * 100) / 100;
  const pct = x => x.valor ? Math.round((x.solicitado + x.comSC + x.estoque) / x.valor * 1000) / 10 : 0;
  const resumo = [...r.porSetor].map(([setor, x]) => ({
    'Planta / Setor': setor, 'Equipamentos': x.equips.size, 'Linhas': x.linhas, 'Códigos': x.codigos.size,
    'Valor total': din(x.valor), 'Falta pedir (Sem SC)': din(x.semSC), 'Solicitado': din(x.solicitado), 'Com SC': din(x.comSC), 'Atendido pelo estoque': din(x.estoque),
    '% resolvido (valor)': pct(x), 'SCs': [...x.scs].join(', '),
  }));
  resumo.push({ 'Planta / Setor': 'TOTAL', 'Equipamentos': r.porEquip.size, 'Linhas': r.total.linhas, 'Códigos': r.total.codigos.size,
    'Valor total': din(r.total.valor), 'Falta pedir (Sem SC)': din(r.total.semSC), 'Solicitado': din(r.total.solicitado), 'Com SC': din(r.total.comSC), 'Atendido pelo estoque': din(r.total.estoque),
    '% resolvido (valor)': pct(r.total), 'SCs': '' });
  const porEquip = [...r.porEquip.values()].map(e => ({
    'Planta / Setor': e.setor, 'Equipamento': e.equipamento, 'TAG (árvore)': e.tag, 'Materiais (linhas)': e.linhas, 'Códigos': e.codigos.size,
    'Valor total': din(e.valor), 'Falta pedir (Sem SC)': din(e.semSC), 'Solicitado': din(e.solicitado), 'Com SC': din(e.comSC), 'Atendido pelo estoque': din(e.estoque),
    '% resolvido (valor)': pct(e), 'SCs': [...e.scs].join(', '),
  }));
  const detalhado = r.linhas.map(l => ({
    'Planta / Setor': l.setor, 'Equipamento': l.equipamento, 'TAG (árvore)': l._tag, 'Item': l.item, 'Atividade': l.atividade, 'Tarefa': l.tarefa,
    'Código': l.codigo, 'Material': l.descricao, 'Qtde': l.qtde, 'UN': l.unidade,
    'Valor Unit.': l.valorUnit, 'Valor Total': l._valor, 'SC': l._sc, 'Status': l._status, 'Origem': l.manual ? 'Manual' : 'Planilha',
  }));
  const setoresCols = [...r.porSetor.keys()];
  const consolidado = r.grupos.map(g => {
    const x = { 'Código': g.codigo, 'Material': g.descricao, 'UN': g.unidade };
    setoresCols.forEach(s => { x[s] = g.porSetor[s] || 0; });
    Object.assign(x, {
      'Necessidade': din(g.total), 'Saldo Estoque': g.saldo, 'Mínimo': g.minimo || '', 'A solicitar': g.sugestao,
      'Valor Unit.': g.valorUnit, 'Valor Total': din(g.valorTotal), 'Valor a solicitar': din(g.valorPendente),
      'Equipamentos': [...g.equipamentos].join('; '), 'SC': [...g.scs].join(', '), 'Status': g.status,
    });
    return x;
  });
  const folha = (rows, larguras) => { const ws = XLSX.utils.json_to_sheet(rows); ws['!cols'] = larguras.map(w => ({ wch: w })); return ws; };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, folha(resumo, [16, 13, 8, 9, 14, 18, 13, 13, 14, 30]), 'Resumo por Planta');
  XLSX.utils.book_append_sheet(wb, folha(porEquip, [14, 40, 14, 16, 9, 14, 18, 13, 13, 14, 30]), 'Por Equipamento');
  XLSX.utils.book_append_sheet(wb, folha(detalhado, [14, 36, 14, 8, 30, 30, 12, 44, 8, 6, 11, 12, 12, 11, 9]), 'Materiais por Equipamento');
  XLSX.utils.book_append_sheet(wb, folha(consolidado, [12, 44, 6, ...setoresCols.map(() => 8), 11, 12, 9, 11, 11, 12, 15, 50, 14, 11]), 'Consolidado por Código');
  const sufixo = [o.setor, o.status].filter(Boolean).join('-');
  XLSX.writeFile(wb, `relatorio-parada${sufixo ? '-' + sufixo : ''}-${new Date().toISOString().slice(0, 10)}.xlsx`);
  App.toast('Relatório Excel gerado.', 'success');
  return true;
}

// Logo embutida no HTML do relatório (data URL), a partir da logo já carregada
// no menu lateral — assim aparece na janela nova e no PDF sem depender de caminho.
function parLogoDataUrl() {
  const abs = new URL('assets/logo-icon.png', location.href).href;
  try {
    const img = document.querySelector('.brand-mark img');
    if (!img || !img.complete || !img.naturalWidth) return abs;
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    return c.toDataURL('image/png');
  } catch (e) { return abs; }
}

function imprimirRelatorioParada(o) {
  const r = parDadosRelatorio(o);
  if (!r.linhas.length) { App.toast('Nenhum material com esses filtros.', 'danger'); return false; }
  const cfg = Store.config.paradaImport || {};
  const esc = escapeHtml, $ = v => App.fmtMoney(v || 0);
  const pct = x => x.valor ? Math.round((x.solicitado + x.comSC + x.estoque) / x.valor * 100) + '%' : '—';
  const cor = { 'Sem SC': '#b42318', 'Parcial': '#b54708', 'Estoque': '#6a9a1f', 'Solicitado': '#175cd3', 'Com SC': '#067647' };
  const resumoLinha = (nome, x, extra) => `<tr${extra || ''}><td>${nome}</td><td class="n">${x.equips.size}</td><td class="n">${x.linhas}</td><td class="n">${x.codigos.size}</td>
    <td class="n">${$(x.valor)}</td><td class="n" style="color:${cor['Sem SC']}">${$(x.semSC)}</td><td class="n" style="color:${cor.Solicitado}">${$(x.solicitado)}</td><td class="n" style="color:${cor['Com SC']}">${$(x.comSC)}</td><td class="n" style="color:${cor.Estoque}">${$(x.estoque)}</td><td class="n">${pct(x)}</td></tr>`;
  const cabResumo = `<tr><th>Planta / Setor</th><th class="n">Equip.</th><th class="n">Linhas</th><th class="n">Códigos</th><th class="n">Valor total</th><th class="n">Falta pedir</th><th class="n">Solicitado</th><th class="n">Com SC</th><th class="n">Estoque</th><th class="n">% resolvido</th></tr>`;

  let secoes = '';
  r.porSetor.forEach((xs, setor) => {
    const equips = [...r.porEquip.values()].filter(e => e.setor === setor);
    secoes += `<section class="planta"><h2>${esc(setor)} <small>${equips.length} equipamento(s) · ${xs.linhas} linha(s) · ${$(xs.valor)} · falta pedir ${$(xs.semSC)}</small></h2>`;
    if (o.soResumo) {
      secoes += `<table><tr><th>Equipamento</th><th>TAG</th><th class="n">Linhas</th><th class="n">Valor</th><th class="n">Falta pedir</th><th class="n">Pedido / estoque</th><th>SCs</th></tr>
        ${equips.map(e => `<tr><td>${esc(e.equipamento)}</td><td>${esc(e.tag)}</td><td class="n">${e.linhas}</td><td class="n">${$(e.valor)}</td><td class="n" style="color:${cor['Sem SC']}">${$(e.semSC)}</td><td class="n">${$(e.solicitado + e.comSC + e.estoque)}</td><td>${esc([...e.scs].join(', '))}</td></tr>`).join('')}</table>`;
    } else {
      equips.forEach(e => {
        secoes += `<div class="equip"><h3>${esc(e.equipamento)}${e.tag ? ` <span class="tag">${esc(e.tag)}</span>` : ''} <small>${e.linhas} material(is) · ${$(e.valor)}${e.semSC ? ` · falta pedir ${$(e.semSC)}` : ''}</small></h3>
          <table><tr><th>Item</th><th>Atividade / Tarefa</th><th>Código</th><th>Material</th><th class="n">Qtde</th><th>UN</th><th class="n">Valor</th><th>SC</th><th>Status</th></tr>
          ${e.itens.map(l => `<tr><td>${esc(l.item || '')}</td><td>${esc(l.tarefa || l.atividade || '')}</td><td class="mono">${esc(l.codigo)}</td><td>${esc(l.descricao)}</td>
            <td class="n">${parFmtQtd(l.qtde)}</td><td>${esc(l.unidade || '')}</td><td class="n">${l._valor ? $(l._valor) : '—'}</td><td class="mono">${esc(l._sc || '')}</td>
            <td><b style="color:${cor[l._status]}">${l._status}</b></td></tr>`).join('')}</table></div>`;
      });
    }
    secoes += '</section>';
  });

  const logo = parLogoDataUrl();
  const html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Relatório da Parada — ${esc(cfg.nome || 'Parada de Manutenção')}</title>
<style>
  body{font-family:Segoe UI,Arial,sans-serif;color:#1d2939;margin:24px;font-size:11.5px}
  .cab{display:flex;align-items:center;gap:14px;padding-bottom:10px;margin-bottom:14px;border-bottom:3px solid #0b5a2c}
  .cab img{width:54px;height:54px;object-fit:contain} .marca{line-height:1.15} .marca b{font-size:20px;color:#0b5a2c;letter-spacing:.3px} .marca span{display:block;font-size:10.5px;color:#667085;text-transform:uppercase;letter-spacing:.8px}
  .cab .tit{margin-left:auto;text-align:right}
  h1{font-size:17px;margin:0 0 2px} .sub{color:#667085}
  h2{font-size:15px;margin:22px 0 8px;padding:6px 10px;background:#e8f1ea;border-left:4px solid #0b5a2c;color:#0b5a2c}
  h2 small,h3 small{font-weight:normal;color:#667085;font-size:11px;margin-left:6px}
  h3{font-size:12.5px;margin:14px 0 5px} .tag{font-family:Consolas,monospace;font-size:10.5px;background:#f2f4f7;padding:1px 5px;border-radius:4px}
  table{width:100%;border-collapse:collapse;margin-bottom:6px} th,td{border:1px solid #d0d5dd;padding:3px 6px;text-align:left;vertical-align:top}
  th{background:#f2f4f7;font-size:10.5px} .n{text-align:right;white-space:nowrap} .mono{font-family:Consolas,monospace;white-space:nowrap}
  .total td{font-weight:bold;background:#f9fafb} .equip{break-inside:avoid}
  .noprint{position:fixed;top:12px;right:12px} .noprint button{padding:8px 14px;font-size:13px;cursor:pointer}
  @media print{.noprint{display:none} body{margin:0} section.planta{break-before:page} section.planta:first-of-type{break-before:auto} @page{size:A4 landscape;margin:12mm}}
</style></head><body>
<div class="noprint" style="top:auto;bottom:12px;"><button onclick="print()">Imprimir / Salvar PDF</button></div>
<div class="cab">
  <img src="${logo}" alt="FertGrow">
  <div class="marca"><b>FertGrow</b><span>Manutenção · PCM</span></div>
  <div class="tit"><h1>${esc(cfg.nome || 'Parada de Manutenção')} — Materiais</h1>
    <div class="sub">${esc(parDescricaoFiltros(o))} · gerado em ${new Date().toLocaleString('pt-BR')}</div></div>
</div>
<table>${cabResumo}${[...r.porSetor].map(([s, x]) => resumoLinha(esc(s), x)).join('')}${r.porSetor.size > 1 ? resumoLinha('TOTAL', r.total, ' class="total"') : ''}</table>
${secoes}
</body></html>`;
  const w = window.open('', '_blank');
  if (!w) { App.toast('O navegador bloqueou a janela do relatório — libere pop-ups para este site.', 'danger'); return false; }
  w.document.open(); w.document.write(html); w.document.close();
  return true;
}

/* ==========================================================================
   Plano da Parada pela árvore de Ativos
   Cada linha do escopo é ligada a um ativo por: (1) ativoId gravado na linha
   (lançada pela árvore/form manual); (2) vínculo salvo em
   config.paradaVinculos ("setor|EQUIPAMENTO" da planilha → ativoId); ou
   (3) nome idêntico ao de um ativo da pasta do mesmo setor.
   ========================================================================== */
const PAR_STOP = new Set(['DE', 'DA', 'DO', 'DAS', 'DOS', 'E', 'A', 'O', 'C/', 'P/']);
function parNorm(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim(); }
function parPastaNomeDoAtivo(a) { return (Store.caminhoPasta(a.pastaId) || '').split(' / ').pop(); }
function parSetorDoAtivo(a) { return parSetorDaPasta(parPastaNomeDoAtivo(a)); }
function parChaveEquip(setor, equip) { return `${setor}|${parNorm(equip)}`; }
function parVinculos() { return Store.config.paradaVinculos || {}; }

function parIndiceAtivos() {
  const porNome = new Map(), dup = new Set();
  Store.all('ativos').forEach(a => {
    const k = parChaveEquip(parSetorDoAtivo(a), a.nome);
    if (porNome.has(k)) dup.add(k); else porNome.set(k, a.id);
  });
  dup.forEach(k => porNome.delete(k));
  return porNome;
}
function parAtivoIdDaLinha(l, idx, vinc) {
  if (l.ativoId) return l.ativoId;
  const k = parChaveEquip(l.setor, l.equipamento);
  return vinc[k] || idx.get(k) || '';
}
function parLinhasPorAtivo() {
  const idx = parIndiceAtivos(), vinc = parVinculos();
  const m = new Map(), soltas = [];
  Store.all('paradaEscopo').forEach(l => {
    const id = parAtivoIdDaLinha(l, idx, vinc);
    if (id && Store.get('ativos', id)) { if (!m.has(id)) m.set(id, []); m.get(id).push(l); }
    else soltas.push(l);
  });
  return { porAtivo: m, soltas };
}
// Para os badges da árvore — conta só, sem montar nada pesado por ativo.
function parContagemPorAtivo() {
  const { porAtivo } = parLinhasPorAtivo();
  const r = new Map();
  porAtivo.forEach((ls, id) => r.set(id, { n: ls.length, valor: ls.reduce((s, l) => s + l.qtde * (l.valorUnit || 0), 0) }));
  return r;
}

// Sugestão de ativo para um nome da planilha que não bateu exatamente.
function parTokens(s) { return parNorm(s).split(/[\s\-\/]+/).filter(t => t && !PAR_STOP.has(t)).map(t => t.length > 4 ? t.replace(/S$/, '') : t); }
function parSugerirAtivo(nomeEscopo, candidatos) {
  const te = parTokens(nomeEscopo);
  const numsE = te.filter(t => /^\d+$/.test(t)).map(Number);
  let melhor = null, melhorScore = 0;
  candidatos.forEach(a => {
    const ta = parTokens(a.nome);
    const numsA = ta.filter(t => /^\d+$/.test(t)).map(Number);
    if (numsE.length && numsA.length && !numsE.every(n => numsA.includes(n))) return;
    const sigla = ta.filter(t => !/^\d+$/.test(t)).map(t => t[0]).join('');
    let score;
    if (te.length === 1 && te[0] === sigla) score = 1; // CCM ↔ CENTRO DE CONTROLE DE MOTORES
    else {
      const bate = (t, u) => t === u || (t.length >= 4 && u.length >= 4 && t.slice(0, 4) === u.slice(0, 4)); // DOSADORES ≈ DOSAGEM
      const comuns = te.filter(t => !/^\d+$/.test(t) && ta.some(u => bate(t, u))).length;
      const palavras = te.filter(t => !/^\d+$/.test(t)).length || 1;
      score = comuns / palavras;
      if (numsE.length && !numsA.length) score *= 0.8;
    }
    if (score > melhorScore) { melhorScore = score; melhor = a; }
  });
  return melhorScore >= 0.6 ? melhor : null;
}

function parStatusSimples(l) {
  const scMap = new Map(Store.all('solicitacoesCompra').map(s => [s.id, s]));
  return { st: parStatusLinha(l, scMap), sc: parSCdaLinha(l, scMap) };
}

// ------------------------------------------------- Modal: materiais de 1 ativo
function abrirPlanoParadaAtivo(ativoId, opts = {}) {
  const a = Store.get('ativos', ativoId);
  if (!a) return;
  const setor = parSetorDoAtivo(a);
  const catalogo = new Map();
  Store.all('estoque').forEach(e => { if (e.codigo && !catalogo.has(e.codigo)) catalogo.set(e.codigo, { descricao: e.descricao, unidade: (e.unidade || 'UND').toUpperCase(), valorUnit: e.custoUnitario || 0 }); });
  Store.all('paradaEscopo').forEach(l => catalogo.set(l.codigo, { descricao: l.descricao, unidade: l.unidade, valorUnit: l.valorUnit || catalogo.get(l.codigo)?.valorUnit || 0 }));
  const inp = 'background:var(--surface-2);border:1px solid var(--border);border-radius:6px;padding:7px 9px;color:var(--text);font-size:13px;box-sizing:border-box;width:100%;';
  let confirmandoDel = '';

  const body = document.createElement('div');
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;gap:8px;justify-content:space-between;width:100%;flex-wrap:wrap;';
  footer.innerHTML = `
    <div>${opts.voltar ? `<button class="btn" id="ppVoltar">${Icon('arrow-left', 14)} Voltar para a pasta</button>` : ''}</div>
    <div style="display:flex;gap:8px;">
      <button class="btn" id="ppIrAba">${Icon('layers', 14)} Abrir aba Parada</button>
      <button class="btn btn-primary" id="ppFechar">Fechar</button>
    </div>`;
  App.openModal({ title: `Materiais da Parada — ${String(a.nome).trim()}`, body, footer, size: 'lg' });

  function desenhar() {
    const linhas = parLinhasPorAtivo().porAtivo.get(a.id) || [];
    const total = linhas.reduce((s, l) => s + l.qtde * (l.valorUnit || 0), 0);
    body.innerHTML = `
      <div class="cell-tag" style="margin-bottom:4px;">${escapeHtml(Store.caminhoPasta(a.pastaId) || '')}</div>
      <div class="text-muted" style="font-size:12.5px;margin-bottom:14px;">
        <span class="cell-tag">${escapeHtml(String(a.tag || '').trim())}</span> · setor <strong>${escapeHtml(setor)}</strong> ·
        <strong>${linhas.length}</strong> material(is) · ${App.fmtMoney(total)}
      </div>
      <datalist id="ppCodigos">${[...catalogo.entries()].slice(0, 5000).map(([c, x]) => `<option value="${escapeHtml(c)}">${escapeHtml(x.descricao || '')}</option>`).join('')}</datalist>
      <div class="card" style="padding:12px;margin-bottom:14px;">
        <div style="font-weight:600;font-size:12.5px;margin-bottom:8px;">${Icon('plus', 13)} Adicionar material para este equipamento</div>
        <div style="display:grid;grid-template-columns:130px 1fr 90px 70px;gap:8px;margin-bottom:8px;">
          <input id="ppCod" list="ppCodigos" placeholder="Código" style="${inp}">
          <input id="ppDesc" placeholder="Material" style="${inp}">
          <input id="ppQtd" type="number" min="0" step="any" placeholder="Qtde" style="${inp}">
          <input id="ppUn" value="UND" placeholder="UN" style="${inp}">
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:8px;">
          <input id="ppAtiv" placeholder="Atividade principal (opcional)" value="${escapeHtml(desenhar._ativ || '')}" style="${inp}">
          <input id="ppTarefa" placeholder="Tarefa (opcional)" style="${inp}">
          <button class="btn btn-primary" id="ppAdd">${Icon('plus', 14)} Adicionar</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Código</th><th>Material</th><th style="text-align:right;">Qtde</th><th>UN</th><th>Atividade / Tarefa</th><th style="text-align:right;">Valor</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${linhas.map(l => { const s = parStatusSimples(l); return `
              <tr>
                <td class="cell-tag">${escapeHtml(l.codigo)}</td>
                <td><strong>${escapeHtml(l.descricao)}</strong>${l.setor !== setor ? `<div class="text-muted" style="font-size:11px;">setor ${escapeHtml(l.setor)}</div>` : ''}</td>
                <td style="text-align:right;"><input type="number" min="0" step="any" data-pp-qtd="${l.id}" value="${l.qtde}" style="${inp}width:80px;text-align:right;padding:5px 7px;"></td>
                <td>${escapeHtml(l.unidade)}</td>
                <td>${escapeHtml(l.atividade || '')}${l.tarefa ? `<div class="text-muted" style="font-size:11px;">${escapeHtml(l.tarefa)}</div>` : ''}</td>
                <td style="text-align:right;">${l.valorUnit ? App.fmtMoney(l.qtde * l.valorUnit) : '—'}</td>
                <td><span class="badge badge-${PAR_STATUS_BADGE[s.st]}">${s.st}</span>${s.sc ? `<div class="cell-tag" style="font-size:11px;">SC ${escapeHtml(s.sc)}</div>` : ''}</td>
                <td><button class="btn btn-sm btn-danger" data-pp-del="${l.id}" title="Remover">${confirmandoDel === l.id ? 'Confirmar?' : Icon('trash', 12)}</button></td>
              </tr>`; }).join('') || `<tr><td colspan="8"><div class="empty">${Icon('package', 26)}<span>Nenhum material planejado para este equipamento ainda.</span></div></td></tr>`}
          </tbody>
        </table>
      </div>`;
    renderIcons(body);
    const $ = i => body.querySelector('#' + i);
    $('ppCod').addEventListener('change', () => {
      const c = $('ppCod').value.trim().toUpperCase(); $('ppCod').value = c;
      const x = catalogo.get(c);
      if (x) { $('ppDesc').value = x.descricao || ''; $('ppUn').value = x.unidade || 'UND'; $('ppQtd').focus(); }
    });
    const adicionar = () => {
      const codigo = $('ppCod').value.trim().toUpperCase();
      const descricao = $('ppDesc').value.trim().toUpperCase();
      const qtde = Number(String($('ppQtd').value).replace(',', '.')) || 0;
      if (!codigo || !descricao || !(qtde > 0)) { App.toast('Informe código, material e quantidade.', 'danger'); return; }
      desenhar._ativ = $('ppAtiv').value.trim();
      Store.add('paradaEscopo', {
        setor, equipamento: parNorm(a.nome), item: '', atividade: desenhar._ativ, tarefa: $('ppTarefa').value.trim(),
        codigo, descricao, unidade: ($('ppUn').value.trim() || 'UND').toUpperCase(), qtdeDesejada: qtde, qtde,
        valorUnit: catalogo.get(codigo)?.valorUnit || 0, ativoId: a.id, ativoTag: String(a.tag || '').trim(), manual: true,
      });
      App.toast(`${codigo} adicionado.`, 'success');
      desenhar();
      body.querySelector('#ppCod').focus();
    };
    $('ppAdd').addEventListener('click', adicionar);
    ['ppQtd', 'ppTarefa'].forEach(i => $(i).addEventListener('keydown', e => { if (e.key === 'Enter') adicionar(); }));
    body.querySelectorAll('[data-pp-qtd]').forEach(el => el.addEventListener('change', () => {
      const v = Number(String(el.value).replace(',', '.'));
      if (!(v > 0)) { App.toast('Quantidade inválida — para tirar o material use a lixeira.', 'danger'); el.value = Store.get('paradaEscopo', el.dataset.ppQtd)?.qtde; return; }
      Store.update('paradaEscopo', el.dataset.ppQtd, { qtde: v });
      desenhar();
    }));
    body.querySelectorAll('[data-pp-del]').forEach(b => b.addEventListener('click', () => {
      const id = b.dataset.ppDel;
      if (confirmandoDel !== id) { confirmandoDel = id; desenhar(); return; }
      confirmandoDel = '';
      const lDel = Store.get('paradaEscopo', id);
      if (lDel) parGuardarLixeira([lDel], `linha ${lDel.codigo}`);
      Store.remove('paradaEscopo', id);
      App.toast('Material removido.', 'success');
      desenhar();
    }));
  }
  desenhar();
  document.getElementById('ppFechar').onclick = App.closeModal;
  document.getElementById('ppVoltar')?.addEventListener('click', () => abrirPlanoParadaPasta(opts.voltar === 'raiz' ? null : opts.voltar));
  document.getElementById('ppIrAba').onclick = () => {
    App.closeModal();
    _estAba = 'parada'; _parSetor = ''; _parModo = 'detalhado'; _parBusca = parNorm(a.nome); _parStatus = '';
    App.navigate('estoque');
  };
}

// ------------------------------------------- Modal: plano de uma pasta inteira
// Filtros do "Plano da Parada" (ficam lembrados ao voltar de um equipamento).
let _ppSetor = '';
let _ppSoComMaterial = false;
function abrirPlanoParadaPasta(pastaId) {
  const pasta = pastaId ? Store.get('pastas', pastaId) : null;
  const descendentesPasta = (id) => {
    const ids = new Set([id]);
    let mudou = true;
    while (mudou) { mudou = false; Store.all('pastas').forEach(p => { if (p.parentId && ids.has(p.parentId) && !ids.has(p.id)) { ids.add(p.id); mudou = true; } }); }
    return ids;
  };
  const body = document.createElement('div');
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;width:100%;';
  footer.innerHTML = `<button class="btn" id="ppPastaAba">${Icon('layers', 14)} Abrir aba Parada</button><button class="btn btn-primary" id="ppPastaFechar">Fechar</button>`;
  App.openModal({ title: `Plano da Parada — ${pasta ? pasta.nome.trim() : 'Todos os ativos'}`, body, footer, size: 'lg' });

  function desenhar() {
    const pastasIds = pasta ? descendentesPasta(pasta.id) : null;
    const ativosPasta = Store.all('ativos').filter(a => !pastasIds || pastasIds.has(a.pastaId));
    const { porAtivo, soltas } = parLinhasPorAtivo();
    const linhasDe = id => porAtivo.get(id) || [];
    const ordSetor = (x, y) => (/^P\d/.test(x) ? 0 : 1) - (/^P\d/.test(y) ? 0 : 1) || x.localeCompare(y, 'pt-BR', { numeric: true });
    const setoresDisp = [...new Set(ativosPasta.map(parSetorDoAtivo))].filter(Boolean).sort(ordSetor);
    if (_ppSetor && !setoresDisp.includes(_ppSetor)) _ppSetor = '';
    const ativosSetor = ativosPasta.filter(a => !_ppSetor || parSetorDoAtivo(a) === _ppSetor);
    const ativos = ativosSetor.filter(a => !_ppSoComMaterial || linhasDe(a.id).length);
    const setoresPasta = new Set(ativosSetor.map(parSetorDoAtivo));
    const nComMatSetor = s => ativosPasta.filter(a => parSetorDoAtivo(a) === s && linhasDe(a.id).length).length;
    const comMat = ativosSetor.filter(a => linhasDe(a.id).length).length;
    const totalItens = ativosSetor.reduce((s, a) => s + linhasDe(a.id).length, 0);
    const totalValor = ativosSetor.reduce((s, a) => s + linhasDe(a.id).reduce((t, l) => t + l.qtde * (l.valorUnit || 0), 0), 0);

    // Nomes da planilha sem vínculo, só dos setores desta pasta.
    const gruposSoltos = new Map();
    soltas.filter(l => (!pasta && !_ppSetor) || setoresPasta.has(l.setor)).forEach(l => {
      const k = parChaveEquip(l.setor, l.equipamento);
      if (!gruposSoltos.has(k)) gruposSoltos.set(k, { chave: k, setor: l.setor, equipamento: l.equipamento || '(sem equipamento)', n: 0 });
      gruposSoltos.get(k).n++;
    });
    const soltosArr = [...gruposSoltos.values()].sort((x, y) => x.setor.localeCompare(y.setor) || x.equipamento.localeCompare(y.equipamento));
    const candidatosDoSetor = s => Store.all('ativos').filter(a => parSetorDoAtivo(a) === s).sort((x, y) => String(x.nome).localeCompare(String(y.nome), 'pt-BR', { numeric: true }));
    const ativosOrd = [...ativos].sort((x, y) => (linhasDe(y.id).length > 0) - (linhasDe(x.id).length > 0) || parSetorDoAtivo(x).localeCompare(parSetorDoAtivo(y)) || String(x.tag).localeCompare(String(y.tag), 'pt-BR', { numeric: true }));

    const chip = (val, label) => `<button type="button" class="btn btn-sm ${_ppSetor === val ? 'btn-primary' : ''}" data-pp-setor="${escapeHtml(val)}">${label}</button>`;
    body.innerHTML = `
      <div class="flex" style="gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
        <div class="flex" style="gap:4px;flex-wrap:wrap;">
          ${chip('', 'Todos os setores')}
          ${setoresDisp.map(x => chip(x, `${escapeHtml(x)}${nComMatSetor(x) ? ` <span style="opacity:.7;font-weight:normal;">(${nComMatSetor(x)})</span>` : ''}`)).join('')}
        </div>
        <label class="flex" style="gap:6px;align-items:center;font-size:12.5px;cursor:pointer;margin-left:auto;">
          <input type="checkbox" id="ppSoComMat" ${_ppSoComMaterial ? 'checked' : ''}> Só equipamentos com material
        </label>
      </div>
      <div class="grid grid-4" style="margin-bottom:14px;">
        <div class="kpi-card"><div class="kpi-label">Equipamentos</div><div class="kpi-value" style="font-size:22px;">${ativosSetor.length}</div></div>
        <div class="kpi-card"><div class="kpi-label">Com material</div><div class="kpi-value" style="font-size:22px;color:var(--success);">${comMat}</div></div>
        <div class="kpi-card"><div class="kpi-label">Materiais</div><div class="kpi-value" style="font-size:22px;">${totalItens}</div></div>
        <div class="kpi-card"><div class="kpi-label">Valor</div><div class="kpi-value" style="font-size:18px;">${App.fmtMoney(totalValor)}</div></div>
      </div>
      ${soltosArr.length ? `
      <div class="card" style="margin-bottom:14px;border-color:rgba(242,183,5,.45);">
        <div class="flex" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div style="font-weight:600;font-size:13px;">${Icon('alert', 14)} ${soltosArr.length} equipamento(s) da planilha sem vínculo com a árvore</div>
          <button class="btn btn-sm btn-accent" id="ppVincTodos">${Icon('check', 13)} Vincular todos os sugeridos</button>
        </div>
        <div class="text-muted" style="font-size:11.5px;margin-bottom:8px;">O nome na planilha é diferente do nome na árvore. Escolha o ativo correspondente — a sugestão já vem marcada quando é parecida.</div>
        <div style="max-height:260px;overflow-y:auto;">
          <table style="width:100%;font-size:12.5px;">
            <tbody>${soltosArr.map(g => {
              const cands = candidatosDoSetor(g.setor);
              const sug = parSugerirAtivo(g.equipamento, cands);
              return `<tr>
                <td class="cell-tag" style="width:46px;">${escapeHtml(g.setor)}</td>
                <td><strong>${escapeHtml(g.equipamento)}</strong> <span class="text-muted">(${g.n})</span></td>
                <td style="width:45%;"><select data-pp-vsel="${escapeHtml(g.chave)}" style="width:100%;background:var(--surface-2);border:1px solid var(--border);border-radius:6px;padding:5px 7px;color:var(--text);font-size:12.5px;">
                  <option value="">— escolher ativo —</option>
                  ${cands.map(c => `<option value="${c.id}" ${sug && sug.id === c.id ? 'selected' : ''}>${escapeHtml(String(c.nome).trim())} · ${escapeHtml(String(c.tag || '').trim())}</option>`).join('')}
                </select>${sug ? '<div class="text-muted" style="font-size:10.5px;">sugerido</div>' : ''}</td>
                <td style="width:80px;"><button class="btn btn-sm" data-pp-vinc="${escapeHtml(g.chave)}">Vincular</button></td>
              </tr>`; }).join('')}</tbody>
          </table>
        </div>
      </div>` : ''}
      <div class="table-wrap">
        <table>
          <thead><tr><th>Setor</th><th>TAG</th><th>Equipamento</th><th style="text-align:right;">Materiais</th><th style="text-align:right;">Valor</th><th></th></tr></thead>
          <tbody>${ativosOrd.map(a => { const ls = linhasDe(a.id); const v = ls.reduce((t, l) => t + l.qtde * (l.valorUnit || 0), 0); return `
            <tr>
              <td class="cell-tag">${escapeHtml(parSetorDoAtivo(a))}</td>
              <td class="cell-tag">${escapeHtml(String(a.tag || '').trim())}</td>
              <td><strong>${escapeHtml(String(a.nome).trim())}</strong></td>
              <td style="text-align:right;">${ls.length ? `<span class="badge badge-accent">${ls.length}</span>` : '<span class="text-muted">—</span>'}</td>
              <td style="text-align:right;">${v ? App.fmtMoney(v) : '—'}</td>
              <td><button class="btn btn-sm ${ls.length ? '' : 'btn-primary'}" data-pp-ativo="${a.id}">${Icon(ls.length ? 'eye' : 'plus', 13)} ${ls.length ? 'Ver / editar' : 'Planejar'}</button></td>
            </tr>`; }).join('') || `<tr><td colspan="6"><div class="empty">${Icon('box', 26)}<span>${_ppSoComMaterial ? 'Nenhum equipamento com material neste filtro.' : 'Nenhum ativo neste filtro.'}</span></div></td></tr>`}</tbody>
        </table>
      </div>`;
    renderIcons(body);

    const vincular = (pares) => {
      const v = { ...parVinculos() };
      pares.forEach(([k, id]) => { if (id) v[k] = id; });
      Store.config = { ...Store.config, paradaVinculos: v };
    };
    body.querySelectorAll('[data-pp-vinc]').forEach(b => b.addEventListener('click', () => {
      const k = b.dataset.ppVinc;
      const sel = body.querySelector(`[data-pp-vsel="${CSS.escape(k)}"]`);
      if (!sel.value) { App.toast('Escolha o ativo correspondente.', 'danger'); return; }
      vincular([[k, sel.value]]);
      App.toast('Equipamento vinculado.', 'success');
      desenhar();
    }));
    body.querySelector('#ppVincTodos')?.addEventListener('click', () => {
      const pares = [...body.querySelectorAll('[data-pp-vsel]')].filter(s => s.value).map(s => [s.dataset.ppVsel, s.value]);
      if (!pares.length) { App.toast('Nenhuma sugestão selecionada.', 'danger'); return; }
      vincular(pares);
      App.toast(`${pares.length} equipamento(s) vinculado(s).`, 'success');
      desenhar();
    });
    body.querySelectorAll('[data-pp-setor]').forEach(b => b.addEventListener('click', () => { _ppSetor = b.dataset.ppSetor; desenhar(); }));
    body.querySelector('#ppSoComMat')?.addEventListener('change', e => { _ppSoComMaterial = e.target.checked; desenhar(); });
    body.querySelectorAll('[data-pp-ativo]').forEach(b => b.addEventListener('click', () => abrirPlanoParadaAtivo(b.dataset.ppAtivo, { voltar: pastaId || 'raiz' })));
  }
  desenhar();
  document.getElementById('ppPastaFechar').onclick = App.closeModal;
  document.getElementById('ppPastaAba').onclick = () => { App.closeModal(); _estAba = 'parada'; App.navigate('estoque'); };
}
