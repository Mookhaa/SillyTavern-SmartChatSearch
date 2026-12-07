// Smart Chat Search
// Buscador estilo WhatsApp para SillyTavern:
//  - busca en TODO el historial del chat (aunque no este cargado en pantalla)
//  - ignora mayusculas y acentos (buscar "arbol" encuentra "árbol")
//  - resalta todas las coincidencias y marca la actual con otro color
//  - flechas para ir a la coincidencia anterior / siguiente + contador "3 de 27"
//  - NUEVO: funciona sola (boton en el menu de opciones), sin depender de TopInfoBar
//  - NUEVO: tambien busca dentro de los campos de la card del personaje
//           (lupa junto al "?" de cada campo)

(function () {
    'use strict';

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const getCtx = () => SillyTavern.getContext();

    // Panel de edicion del personaje (la "card")
    const CARD_ROOT = '#rm_ch_create_block';

    // Pasa a minusculas y quita acentos, conservando la longitud 1 a 1
    // para poder mapear posiciones al texto original.
    function fold(s) {
        let out = '';
        for (let i = 0; i < s.length; i++) {
            const c = s[i];
            const d = c.normalize('NFD')[0] || c;
            out += (d.toLowerCase()[0]) || d;
        }
        return out;
    }

    const state = {
        mode: 'chat', // 'chat' | 'card'
        scope: null, // card: textarea concreto, o null = toda la card
        lastScope: null, // card: ultimo campo usado (para volver a "solo ese campo")
        query: '',
        fq: '',
        hits: [], // chat: [{ id, count }] en orden cronologico
        cardHits: [], // card: [{ el, start }] en orden de lectura
        total: 0,
        pos: 0, // 1..total
        token: 0,
    };

    let bar, input, countEl, prevBtn, nextBtn, subLabel, scopeBtn;
    let debounceTimer = null;

    function chatEl() {
        return document.getElementById('chat');
    }

    // ---------- Busqueda ----------

    function resetResults() {
        state.hits = [];
        state.cardHits = [];
        state.total = 0;
        state.pos = 0;
    }

    function runSearch(q) {
        state.query = q;
        state.fq = fold(q);
        resetResults();

        if (state.mode === 'card') {
            runCardSearch();
            return;
        }

        if (!state.fq) {
            highlightAll();
            updateCount();
            return;
        }

        const chat = getCtx().chat || [];
        for (let i = 0; i < chat.length; i++) {
            const m = chat[i];
            if (!m || typeof m.mes !== 'string') continue;
            const t = fold(m.mes);
            let n = 0;
            let p = t.indexOf(state.fq);
            while (p !== -1) {
                n++;
                p = t.indexOf(state.fq, p + state.fq.length);
            }
            if (n) {
                state.hits.push({ id: i, count: n });
                state.total += n;
            }
        }

        if (state.total > 0) {
            goTo(state.total); // empieza por la mas reciente, como WhatsApp
        } else {
            highlightAll();
            updateCount();
        }
    }

    // ---------- Resaltado (chat) ----------

    function clearMarks(root) {
        root.querySelectorAll('mark.scs-hl').forEach((m) => {
            const parent = m.parentNode;
            if (!parent) return;
            parent.replaceChild(document.createTextNode(m.textContent), m);
            parent.normalize();
        });
    }

    function highlightNode(root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(n) {
                const p = n.parentElement;
                if (!p || p.closest('script,style,mark.scs-hl')) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            },
        });
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);

        const fq = state.fq;
        for (const node of nodes) {
            const text = node.nodeValue;
            const t = fold(text);
            let pos = t.indexOf(fq);
            if (pos === -1) continue;

            const frag = document.createDocumentFragment();
            let last = 0;
            while (pos !== -1) {
                if (pos > last) frag.append(text.slice(last, pos));
                const mark = document.createElement('mark');
                mark.className = 'scs-hl';
                mark.textContent = text.slice(pos, pos + fq.length);
                frag.append(mark);
                last = pos + fq.length;
                pos = t.indexOf(fq, last);
            }
            if (last < text.length) frag.append(text.slice(last));
            node.replaceWith(frag);
        }
    }

    function highlightAll() {
        const root = chatEl();
        if (!root) return;
        clearMarks(root);
        if (!state.fq) return;
        root.querySelectorAll('.mes_text').forEach(highlightNode);
    }

    // ---------- Cargar mensajes viejos ----------

    function mesNode(id) {
        return document.querySelector(`#chat .mes[mesid="${id}"]`);
    }

    function firstRenderedId() {
        let min = Infinity;
        document.querySelectorAll('#chat .mes[mesid]').forEach((el) => {
            const v = Number(el.getAttribute('mesid'));
            if (!Number.isNaN(v) && v < min) min = v;
        });
        return min;
    }

    async function ensureRendered(id) {
        if (mesNode(id)) return true;

        // Intento 1: funcion interna de SillyTavern (carga varios de golpe)
        try {
            const mod = await import('/script.js');
            if (typeof mod.showMoreMessages === 'function') {
                const first = firstRenderedId();
                if (Number.isFinite(first) && first > id) {
                    await mod.showMoreMessages(first - id + 5);
                    await sleep(50);
                    if (mesNode(id)) return true;
                }
            }
        } catch (e) {
            console.debug('[SmartChatSearch] showMoreMessages no disponible, uso el boton', e);
        }

        // Intento 2: pulsar "Mostrar mas mensajes" hasta que aparezca
        for (let i = 0; i < 300; i++) {
            if (mesNode(id)) return true;
            const btn = document.getElementById('show_more_messages');
            if (!btn) break;
            btn.click();
            await sleep(40);
        }
        return !!mesNode(id);
    }

    // ---------- Navegacion (chat) ----------

    function locate(pos) {
        let acc = 0;
        for (const h of state.hits) {
            if (pos <= acc + h.count) return { id: h.id, k: pos - acc - 1 };
            acc += h.count;
        }
        return null;
    }

    async function goTo(pos) {
        if (!state.total) return;
        if (state.mode === 'card') return goToCard(pos);

        const token = ++state.token;
        state.pos = pos;
        updateCount();

        const loc = locate(pos);
        if (!loc) return;

        const ok = await ensureRendered(loc.id);
        if (token !== state.token) return; // llegó otra orden más nueva
        if (!ok) return;

        highlightAll();

        const msg = mesNode(loc.id);
        if (!msg) return;

        const marks = msg.querySelectorAll('mark.scs-hl');
        document.querySelectorAll('mark.scs-current').forEach((m) => m.classList.remove('scs-current'));

        const target = marks.length ? marks[Math.min(loc.k, marks.length - 1)] : msg;
        if (marks.length) target.classList.add('scs-current');
        target.scrollIntoView({ block: 'center', behavior: 'auto' });
    }

    function goPrev() {
        if (!state.total) return;
        goTo(state.pos <= 1 ? state.total : state.pos - 1);
    }

    function goNext() {
        if (!state.total) return;
        goTo(state.pos >= state.total ? 1 : state.pos + 1);
    }

    // ---------- Card del personaje ----------

    let cardLayer = []; // divs de resaltado
    let cardScrollEls = new Set(); // textareas con listener de scroll
    let cardRaf = 0;

    function cardFields() {
        const root = document.querySelector(CARD_ROOT);
        if (!root) return [];
        return [...root.querySelectorAll('textarea')].filter((ta) => !ta.disabled);
    }

    function fieldLabel(ta) {
        let t = '';
        if (ta.id) {
            const l = document.querySelector(`label[for="${CSS.escape(ta.id)}"]`);
            if (l) t = l.textContent;
        }
        if (!t) {
            // busca un titulo hacia arriba
            let p = ta;
            for (let i = 0; i < 4 && p && !t; i++) {
                let s = p.previousElementSibling;
                while (s && !t) {
                    const h = s.matches('h3,h4,label,small,b') ? s : s.querySelector('h3,h4,label,small,b');
                    if (h) t = h.textContent;
                    s = s.previousElementSibling;
                }
                p = p.parentElement;
            }
        }
        if (!t) t = ta.getAttribute('placeholder') || ta.id || 'campo';
        return t.trim().replace(/\s+/g, ' ').slice(0, 40);
    }

    function runCardSearch() {
        if (state.fq) {
            const fields = state.scope ? [state.scope] : cardFields();
            for (const ta of fields) {
                const t = fold(ta.value || '');
                let p = t.indexOf(state.fq);
                while (p !== -1) {
                    state.cardHits.push({ el: ta, start: p });
                    p = t.indexOf(state.fq, p + state.fq.length);
                }
            }
        }
        state.total = state.cardHits.length;

        clearCardHl();
        if (state.total > 0) {
            goToCard(1); // en la card se empieza arriba, en orden de lectura
        } else {
            updateCount();
            updateSub();
        }
    }

    // Abre los desplegables (drawers) que esconden un campo
    async function revealField(ta) {
        if (ta.offsetParent !== null) return;
        let opened = false;
        let d = ta.closest('.inline-drawer');
        while (d) {
            const content = d.querySelector(':scope > .inline-drawer-content');
            const toggle = d.querySelector(':scope > .inline-drawer-toggle');
            if (content && toggle && getComputedStyle(content).display === 'none') {
                toggle.click();
                opened = true;
            }
            d = d.parentElement ? d.parentElement.closest('.inline-drawer') : null;
        }
        if (opened) await sleep(350); // animacion del desplegable
    }

    // Copia invisible del textarea para medir donde cae cada coincidencia
    function makeMirror(ta) {
        const cs = getComputedStyle(ta);
        const m = document.createElement('div');
        [
            'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'letterSpacing',
            'wordSpacing', 'lineHeight', 'textTransform', 'textIndent', 'textAlign', 'tabSize',
            'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'wordBreak',
        ].forEach((p) => { m.style[p] = cs[p]; });
        m.style.position = 'absolute';
        m.style.visibility = 'hidden';
        m.style.left = '-99999px';
        m.style.top = '0';
        m.style.boxSizing = 'border-box';
        m.style.border = '0';
        m.style.width = ta.clientWidth + 'px';
        m.style.whiteSpace = 'pre-wrap';
        m.style.overflowWrap = 'break-word';
        m.textContent = ta.value || '';
        document.body.appendChild(m);
        return m;
    }

    function rangeRects(m, start, len) {
        const tn = m.firstChild;
        if (!tn) return [];
        const r = document.createRange();
        r.setStart(tn, start);
        r.setEnd(tn, Math.min(start + len, tn.nodeValue.length));
        return [...r.getClientRects()];
    }

    function clearCardHl() {
        cardLayer.forEach((e) => e.remove());
        cardLayer = [];
    }

    function renderCardHl() {
        clearCardHl();
        if (state.mode !== 'card' || !state.cardHits.length) return;

        const len = state.fq.length;
        const current = state.cardHits[state.pos - 1];
        const groups = new Map();
        for (const h of state.cardHits) {
            if (!groups.has(h.el)) groups.set(h.el, []);
            groups.get(h.el).push(h);
        }

        let budget = 600; // tope de cajitas para no trabar el celular
        for (const [ta, hits] of groups) {
            if (ta.offsetParent === null || budget <= 0) continue;
            watchScroll(ta);
            const host = ta.offsetParent || document.body;
            const m = makeMirror(ta);
            const mr = m.getBoundingClientRect();
            for (const h of hits) {
                for (const rc of rangeRects(m, h.start, len)) {
                    const top = rc.top - mr.top - ta.scrollTop;
                    if (top + rc.height < 0 || top > ta.clientHeight) continue;
                    if (budget-- <= 0) break;
                    const d = document.createElement('div');
                    d.className = 'scs-card-hl' + (h === current ? ' scs-current' : '');
                    d.style.left = ta.offsetLeft + ta.clientLeft + (rc.left - mr.left) + 'px';
                    d.style.top = ta.offsetTop + ta.clientTop + top + 'px';
                    d.style.width = rc.width + 'px';
                    d.style.height = rc.height + 'px';
                    host.appendChild(d);
                    cardLayer.push(d);
                }
            }
            m.remove();
        }
    }

    function onFieldScroll() {
        if (cardRaf) return;
        cardRaf = requestAnimationFrame(() => {
            cardRaf = 0;
            renderCardHl();
        });
    }

    function watchScroll(ta) {
        if (cardScrollEls.has(ta)) return;
        ta.addEventListener('scroll', onFieldScroll, { passive: true });
        cardScrollEls.add(ta);
    }

    function unwatchAll() {
        cardScrollEls.forEach((ta) => ta.removeEventListener('scroll', onFieldScroll));
        cardScrollEls.clear();
    }

    function scrollParent(el) {
        let p = el.parentElement;
        while (p && p !== document.body) {
            const oy = getComputedStyle(p).overflowY;
            if (/(auto|scroll)/.test(oy) && p.scrollHeight > p.clientHeight + 2) return p;
            p = p.parentElement;
        }
        return document.scrollingElement || document.documentElement;
    }

    // Lleva la coincidencia al centro del campo y del panel
    function scrollToMatch(ta, start) {
        const m = makeMirror(ta);
        const mr = m.getBoundingClientRect();
        const rects = rangeRects(m, start, state.fq.length);
        m.remove();
        if (!rects.length) {
            ta.scrollIntoView({ block: 'center' });
            return;
        }
        const relTop = rects[0].top - mr.top;

        if (ta.scrollHeight > ta.clientHeight + 2) {
            ta.scrollTop = Math.max(0, relTop - ta.clientHeight / 2);
        }

        const taRect = ta.getBoundingClientRect();
        const y = taRect.top + ta.clientTop + relTop - ta.scrollTop;
        const sp = scrollParent(ta);
        const spTop = sp === document.scrollingElement || sp === document.documentElement ? 0 : sp.getBoundingClientRect().top;
        const spH = sp === document.scrollingElement || sp === document.documentElement ? window.innerHeight : sp.clientHeight;
        const desired = spTop + spH * 0.45;
        sp.scrollTop += y - desired;
    }

    async function goToCard(pos) {
        if (!state.total) return;
        const token = ++state.token;
        state.pos = pos;
        updateCount();
        updateSub();

        const h = state.cardHits[pos - 1];
        if (!h) return;

        await revealField(h.el);
        if (token !== state.token) return;

        scrollToMatch(h.el, h.start);
        await sleep(30);
        if (token !== state.token) return;
        renderCardHl();
    }

    // Lupa junto al "?" de cada campo de la card
    function addFieldButtons() {
        const root = document.querySelector(CARD_ROOT);
        if (!root) return false;
        root.querySelectorAll('textarea[id]').forEach((ta) => {
            if (root.querySelector(`.scs-field-btn[data-scs-for="${CSS.escape(ta.id)}"]`)) return;
            const max = root.querySelector(`.editor_maximize[data-for="${CSS.escape(ta.id)}"]`);
            if (!max) return;
            let after = max;
            const nx = max.nextElementSibling;
            if (nx && nx.classList.contains('notes-link')) after = nx;

            const btn = document.createElement('i');
            btn.className = 'scs-field-btn fa-solid fa-magnifying-glass right_menu_button';
            btn.title = 'Buscar en este campo';
            btn.dataset.scsFor = ta.id;
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                openBar('', { mode: 'card', scope: ta });
            });
            after.after(btn);
        });
        return true;
    }

    // ---------- UI ----------

    function updateCount() {
        if (!countEl) return;
        if (!state.fq) {
            countEl.textContent = '';
        } else if (!state.total) {
            countEl.textContent = 'Sin resultados';
        } else {
            countEl.textContent = `${state.pos} de ${state.total}`;
        }
        const off = !state.total;
        prevBtn.classList.toggle('scs-disabled', off);
        nextBtn.classList.toggle('scs-disabled', off);
    }

    function updateSub() {
        if (!subLabel || state.mode !== 'card') return;
        let label;
        if (state.scope) {
            label = 'Solo en: ' + fieldLabel(state.scope);
        } else {
            const h = state.cardHits[state.pos - 1];
            label = h ? 'En: ' + fieldLabel(h.el) : 'Toda la card';
        }
        subLabel.textContent = label;
        scopeBtn.textContent = state.scope ? 'Toda la card' : 'Solo ese campo';
        scopeBtn.style.display = state.scope || state.lastScope ? '' : 'none';
    }

    function setMode(mode, scope) {
        const root = chatEl();
        if (root) clearMarks(root);
        clearCardHl();
        unwatchAll();
        state.token++;
        state.mode = mode;
        state.scope = mode === 'card' ? scope || null : null;
        if (state.scope) state.lastScope = state.scope;
        if (mode === 'chat') state.lastScope = null;
        state.query = '';
        state.fq = '';
        resetResults();
        input.value = '';
        input.placeholder = mode === 'card' ? 'Buscar en la card...' : 'Buscar en el chat...';
        bar.classList.toggle('scs-card', mode === 'card');
        updateCount();
        updateSub();
    }

    function openBar(initial, opts) {
        const mode = (opts && opts.mode) || 'chat';
        const scope = (opts && opts.scope) || null;
        if (mode !== state.mode || (mode === 'card' && scope && scope !== state.scope)) {
            setMode(mode, scope);
        }
        bar.classList.add('scs-open');
        if (typeof initial === 'string' && initial !== '' && initial !== input.value) {
            input.value = initial;
            runSearch(initial);
        }
        setTimeout(() => {
            input.focus();
            input.select();
        }, 30);
    }

    function closeBar() {
        state.token++;
        bar.classList.remove('scs-open');
        input.blur();
        setMode('chat', null);
    }

    function buildBar() {
        bar = document.createElement('div');
        bar.id = 'scs_bar';
        bar.innerHTML = `
            <div id="scs_close" class="scs-btn fa-solid fa-arrow-left" title="Cerrar"></div>
            <input id="scs_input" type="search" enterkeyhint="search" autocomplete="off"
                   autocapitalize="off" spellcheck="false" placeholder="Buscar en el chat...">
            <span id="scs_count"></span>
            <div id="scs_prev" class="scs-btn fa-solid fa-chevron-up" title="Anterior"></div>
            <div id="scs_next" class="scs-btn fa-solid fa-chevron-down" title="Siguiente"></div>
            <div id="scs_sub">
                <span id="scs_sub_label"></span>
                <span id="scs_scope_btn"></span>
            </div>
        `;
        document.body.appendChild(bar);

        input = bar.querySelector('#scs_input');
        countEl = bar.querySelector('#scs_count');
        prevBtn = bar.querySelector('#scs_prev');
        nextBtn = bar.querySelector('#scs_next');
        subLabel = bar.querySelector('#scs_sub_label');
        scopeBtn = bar.querySelector('#scs_scope_btn');

        bar.querySelector('#scs_close').addEventListener('click', closeBar);
        prevBtn.addEventListener('click', goPrev);
        nextBtn.addEventListener('click', goNext);

        scopeBtn.addEventListener('click', () => {
            if (state.scope) {
                state.lastScope = state.scope;
                state.scope = null;
            } else if (state.lastScope) {
                state.scope = state.lastScope;
            }
            runSearch(input.value);
            updateSub();
        });

        input.addEventListener('input', () => {
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => runSearch(input.value), 250);
        });

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                clearTimeout(debounceTimer);
                if (input.value !== state.query) {
                    runSearch(input.value);
                    return;
                }
                // Chat: Enter va a la mas antigua (como WhatsApp). Card: Enter baja.
                const forward = state.mode === 'card' ? !e.shiftKey : e.shiftKey;
                if (forward) goNext();
                else goPrev();
            } else if (e.key === 'Escape') {
                closeBar();
            }
        });

        // Si editas un campo mientras hay resaltado, se quita (quedaria desalineado)
        document.addEventListener('input', (e) => {
            if (state.mode === 'card' && e.target instanceof HTMLTextAreaElement && e.target !== input) {
                clearCardHl();
            }
        });

        updateCount();
    }

    // Espera a que exista un elemento y ejecuta fn una vez
    function whenExists(getter, fn) {
        const el = getter();
        if (el) return fn(el);
        const obs = new MutationObserver(() => {
            const found = getter();
            if (found) {
                obs.disconnect();
                fn(found);
            }
        });
        obs.observe(document.body, { childList: true, subtree: true });
    }

    function closeOptionsMenuIfOpen() {
        setTimeout(() => {
            const opts = document.getElementById('options');
            if (opts && getComputedStyle(opts).display !== 'none') {
                const btn = document.getElementById('options_button');
                if (btn) btn.click();
            }
        }, 120);
    }

    // Boton en el menu de opciones (el de las 3 rayitas del chat).
    // Va ARRIBA del todo: sus vecinos (Nota del autor, Escala CFG) son inofensivos,
    // asi un toque accidental nunca borra ni regenera nada.
    function addOptionsButton() {
        whenExists(
            () => document.querySelector('#options .options-content') || document.getElementById('options'),
            (menu) => {
                if (document.getElementById('option_scs_search')) return;
                const item = document.createElement('a');
                item.id = 'option_scs_search';
                item.innerHTML = '<i class="fa-lg fa-solid fa-magnifying-glass"></i><span>Buscar en el chat</span>';
                item.addEventListener('click', () => {
                    openBar();
                    closeOptionsMenuIfOpen();
                });
                menu.insertBefore(item, menu.firstElementChild);
            },
        );
    }

    // Boton en el menu de la varita (extensiones)
    function addWandButton() {
        whenExists(
            () => document.getElementById('extensionsMenu'),
            (menu) => {
                if (document.getElementById('scs_menu_btn')) return;
                const item = document.createElement('div');
                item.id = 'scs_menu_btn';
                item.className = 'list-group-item flex-container flexGap5';
                item.innerHTML =
                    '<div class="fa-solid fa-magnifying-glass extensionsMenuExtensionButton"></div><span>Buscar en el chat</span>';
                item.addEventListener('click', () => openBar());
                menu.appendChild(item);
            },
        );
    }

    // Si TopInfoBar esta activa: al tocar su campo de busqueda se abre esta barra.
    // (Ya no hace falta para usar la extension; es solo una comodidad.)
    function hookTopInfoBar() {
        const SELECTOR =
            '[id*="top" i][id*="bar" i], [id*="topinfo" i], [id*="top-info" i], [class*="top-info" i], [class*="topinfo" i]';
        document.addEventListener('focusin', (e) => {
            const t = e.target;
            if (!(t instanceof HTMLInputElement)) return;
            if (t.closest('#scs_bar')) return;
            if (!t.closest(SELECTOR)) return;
            if (!/^(search|buscar|sea)/i.test(t.placeholder || '')) return;
            const initial = t.value || '';
            t.blur();
            openBar(initial);
        });
    }

    jQuery(() => {
        buildBar();
        addOptionsButton();
        addWandButton();
        hookTopInfoBar();
        whenExists(() => document.querySelector(CARD_ROOT), () => addFieldButtons());

        try {
            const { eventSource, event_types } = getCtx();
            eventSource.on(event_types.CHAT_CHANGED, closeBar);
        } catch (e) {
            console.warn('[SmartChatSearch] no pude escuchar CHAT_CHANGED', e);
        }

        console.log('[SmartChatSearch] cargada');
    });
})();
