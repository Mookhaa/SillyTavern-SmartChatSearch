// Smart Chat Search
//
// Dos buscadores que NO se mezclan:
//
//  1) BUSCADOR DEL CHAT (barra flotante arriba, estilo WhatsApp)
//     - busca en TODO el historial del chat (aunque no este cargado en pantalla)
//     - ignora mayusculas y acentos (buscar "arbol" encuentra "árbol")
//     - resalta todas las coincidencias y marca la actual con otro color
//     - flechas para ir a la anterior / siguiente + contador "3 de 27"
//     - se abre desde el menu de opciones, el de la varita, o TopInfoBar (si la usas)
//
//  2) BUSCADOR DE LA CARD (una cajita dentro de cada campo del personaje)
//     - cada campo (Descripcion, Primer mensaje, etc.) tiene su propia cajita
//       junto al "?", y busca solo en ese campo
//     - resalta todas las coincidencias y marca la actual
//     - vive dentro del panel de la card, asi SillyTavern no lo cierra al tocarlo

(function () {
    'use strict';

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const getCtx = () => SillyTavern.getContext();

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

    // =====================================================================
    //  1) BUSCADOR DEL CHAT
    // =====================================================================

    const chatSearch = (function () {
        const state = {
            query: '',
            fq: '',
            hits: [], // [{ id, count }] en orden cronologico
            total: 0,
            pos: 0, // 1..total
            token: 0,
        };

        let bar, input, countEl, prevBtn, nextBtn;
        let debounceTimer = null;

        const chatEl = () => document.getElementById('chat');

        // ---------- Busqueda ----------

        function runSearch(q) {
            state.query = q;
            state.fq = fold(q);
            state.hits = [];
            state.total = 0;
            state.pos = 0;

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

        // ---------- Resaltado ----------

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

        // ---------- Navegacion ----------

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

        function open(initial) {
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

        function close() {
            state.token++;
            bar.classList.remove('scs-open');
            input.value = '';
            input.blur();
            state.query = '';
            state.fq = '';
            state.hits = [];
            state.total = 0;
            state.pos = 0;
            const root = chatEl();
            if (root) clearMarks(root);
            updateCount();
        }

        function buildBar() {
            bar = document.createElement('div');
            bar.id = 'scs_bar';
            bar.innerHTML = `
                <div id="scs_close" class="scs-btn fa-solid fa-arrow-left" title="Cerrar"></div>
                <input id="scs_input" type="search" enterkeyhint="search" autocomplete="off"
                       autocapitalize="off" spellcheck="false" placeholder="Buscar en el chat...">
                <span id="scs_count"></span>
                <div id="scs_prev" class="scs-btn fa-solid fa-chevron-up" title="Anterior (más antigua)"></div>
                <div id="scs_next" class="scs-btn fa-solid fa-chevron-down" title="Siguiente (más reciente)"></div>
            `;
            document.body.appendChild(bar);

            input = bar.querySelector('#scs_input');
            countEl = bar.querySelector('#scs_count');
            prevBtn = bar.querySelector('#scs_prev');
            nextBtn = bar.querySelector('#scs_next');

            bar.querySelector('#scs_close').addEventListener('click', close);
            prevBtn.addEventListener('click', goPrev);
            nextBtn.addEventListener('click', goNext);

            input.addEventListener('input', () => {
                clearTimeout(debounceTimer);
                debounceTimer = setTimeout(() => runSearch(input.value), 250);
            });

            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(debounceTimer);
                    if (input.value !== state.query) runSearch(input.value);
                    else if (e.shiftKey) goNext();
                    else goPrev();
                } else if (e.key === 'Escape') {
                    close();
                }
            });

            updateCount();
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
                        open();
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
                    item.addEventListener('click', () => open());
                    menu.appendChild(item);
                },
            );
        }

        // Si TopInfoBar esta activa: al tocar su campo de busqueda se abre esta barra.
        // (No hace falta para usar la extension; es solo una comodidad.)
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
                open(initial);
            });
        }

        function init() {
            buildBar();
            addOptionsButton();
            addWandButton();
            hookTopInfoBar();
            try {
                const { eventSource, event_types } = getCtx();
                eventSource.on(event_types.CHAT_CHANGED, close);
            } catch (e) {
                console.warn('[SmartChatSearch] no pude escuchar CHAT_CHANGED', e);
            }
        }

        return { init };
    })();

    // =====================================================================
    //  2) BUSCADOR DE LA CARD
    // =====================================================================

    const cardSearch = (function () {
        // Panel de edicion del personaje (la "card")
        const CARD_ROOT = '#rm_ch_create_block';
        const MAX_BOXES = 800; // tope de cajitas de resaltado por campo

        const fields = new Map(); // textarea -> estado del campo

        // ---------- Medir donde cae cada coincidencia ----------
        // Se crea una copia invisible del textarea con EXACTAMENTE los mismos estilos
        // y se mide el texto ahi, porque un textarea no deja medir su contenido.

        function makeMirror(ta) {
            const cs = getComputedStyle(ta);
            const m = document.createElement('div');
            for (let i = 0; i < cs.length; i++) {
                const k = cs[i];
                m.style.setProperty(k, cs.getPropertyValue(k));
            }
            Object.assign(m.style, {
                display: 'block',
                position: 'absolute',
                visibility: 'hidden',
                pointerEvents: 'none',
                left: '-99999px',
                top: '0',
                height: 'auto',
                minHeight: '0',
                maxHeight: 'none',
                margin: '0',
                boxSizing: 'border-box',
                borderWidth: '0',
                overflow: 'visible',
                resize: 'none',
                transform: 'none',
                transition: 'none',
                animation: 'none',
                whiteSpace: 'pre-wrap',
                overflowWrap: 'break-word',
                width: ta.clientWidth + 'px',
            });
            m.textContent = ta.value || '';
            document.body.appendChild(m);

            // Calibracion: si el texto de la copia ocupa distinto alto que el real
            // (por ejemplo, un tema con una fuente rara), se ajusta el ancho hasta que coincida.
            if (ta.scrollHeight > ta.clientHeight + 2) {
                const target = ta.scrollHeight;
                if (Math.abs(m.offsetHeight - target) > 2) {
                    const base = ta.clientWidth;
                    for (const d of [-1, 1, -2, 2, -3, 3, -4, 4, -6, 6, -8, 8, -12, 12]) {
                        m.style.width = base + d + 'px';
                        if (Math.abs(m.offsetHeight - target) <= 2) break;
                        m.style.width = base + 'px';
                    }
                }
            }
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

        // ---------- Resaltado ----------

        function clearLayer(f) {
            f.layer.forEach((e) => e.remove());
            f.layer = [];
        }

        // Dibuja las cajitas de color sobre el texto. Devuelve true si la actual quedo visible.
        function render(f) {
            clearLayer(f);
            if (!f.hits.length || f.ta.offsetParent === null) return false;

            const ta = f.ta;
            const len = f.fq.length;
            // La capa se pone en el mismo contenedor que el campo, asi se mueve junto con el
            // cuando SillyTavern hace scroll en cualquier panel interno.
            const host = ta.parentElement || document.body;
            if (host !== document.body && getComputedStyle(host).position === 'static') {
                host.style.position = 'relative';
            }
            const m = makeMirror(ta);
            const mr = m.getBoundingClientRect();
            let budget = MAX_BOXES;
            let currentShown = false;

            f.hits.forEach((start, i) => {
                const isCur = i === f.pos - 1;
                for (const rc of rangeRects(m, start, len)) {
                    // posicion dentro del campo; se recorta a lo que se ve para no salirse del cuadro
                    const top = rc.top - mr.top - ta.scrollTop;
                    const vTop = Math.max(top, 0);
                    const vBottom = Math.min(top + rc.height, ta.clientHeight);
                    if (vBottom - vTop < 2) continue;
                    if (budget-- <= 0) return;
                    const d = document.createElement('div');
                    d.className = 'scs-cf-hl' + (isCur ? ' scs-current' : '');
                    d.dataset.scsFor = ta.id;
                    d.style.left = ta.offsetLeft + ta.clientLeft + (rc.left - mr.left) + 'px';
                    d.style.top = ta.offsetTop + ta.clientTop + vTop + 'px';
                    d.style.width = rc.width + 'px';
                    d.style.height = vBottom - vTop + 'px';
                    host.appendChild(d);
                    f.layer.push(d);
                    if (isCur) currentShown = true;
                }
            });
            m.remove();
            return currentShown;
        }

        function scheduleRender(f) {
            if (f.raf) return;
            f.raf = requestAnimationFrame(() => {
                f.raf = 0;
                render(f);
            });
        }

        // ---------- Mover la vista hasta la coincidencia ----------

        function scrollParent(el) {
            let p = el.parentElement;
            while (p && p !== document.body) {
                const oy = getComputedStyle(p).overflowY;
                if (/(auto|scroll)/.test(oy) && p.scrollHeight > p.clientHeight + 2) return p;
                p = p.parentElement;
            }
            return document.scrollingElement || document.documentElement;
        }

        function scrollToMatch(f, start) {
            const ta = f.ta;
            const m = makeMirror(ta);
            const mr = m.getBoundingClientRect();
            const rects = rangeRects(m, start, f.fq.length);
            m.remove();
            if (!rects.length) {
                ta.scrollIntoView({ block: 'center' });
                return;
            }
            const relTop = rects[0].top - mr.top;

            // 1) dentro del propio campo
            if (ta.scrollHeight > ta.clientHeight + 2) {
                ta.scrollTop = Math.max(0, relTop - ta.clientHeight / 2);
            }

            // 2) el panel entero, tomando en cuenta el teclado
            const taRect = ta.getBoundingClientRect();
            const y = taRect.top + ta.clientTop + relTop - ta.scrollTop;
            const sp = scrollParent(ta);
            const isDoc = sp === document.scrollingElement || sp === document.documentElement;
            const vv = window.visualViewport;
            const vTop = vv ? vv.offsetTop : 0;
            const vBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
            const spRect = isDoc ? { top: 0, bottom: window.innerHeight } : sp.getBoundingClientRect();
            const top = Math.max(spRect.top, vTop) + 90; // deja libre el encabezado
            const bottom = Math.min(spRect.bottom, vBottom);
            const desired = top + (bottom - top) * 0.45;
            sp.scrollTop += y - desired;
        }

        // ---------- Estado de cada campo ----------

        function updateStrip(f) {
            if (!f.fq) {
                f.strip.hidden = true;
                return;
            }
            f.strip.hidden = false;
            f.countEl.textContent = f.hits.length ? `${f.pos} de ${f.hits.length}` : 'Sin resultados';
            f.prev.classList.toggle('scs-disabled', !f.hits.length);
            f.next.classList.toggle('scs-disabled', !f.hits.length);
        }

        // Ultimo recurso: si la capa de color no se pudo mostrar, usa la seleccion nativa
        function nativeSelect(f, start) {
            const ta = f.ta;
            const ro = ta.readOnly;
            try {
                ta.readOnly = true; // evita que salga el teclado
                ta.focus({ preventScroll: true });
                ta.setSelectionRange(start, start + f.fq.length);
            } catch (e) {
                console.debug('[SmartChatSearch] seleccion nativa no disponible', e);
            }
            setTimeout(() => { ta.readOnly = ro; }, 0);
        }

        async function goTo(f, pos) {
            if (!f.hits.length) return;
            const token = ++f.token;
            f.pos = pos;
            updateStrip(f);

            const start = f.hits[pos - 1];
            scrollToMatch(f, start);

            // El teclado o el panel pueden terminar de acomodarse despues: se redibuja un par de veces
            for (const wait of [0, 120, 400]) {
                await sleep(wait);
                if (token !== f.token) return;
                scrollToMatch(f, start);
                const shown = render(f);
                if (!shown && wait === 400) nativeSelect(f, start);
            }
        }

        function run(f, keepPos) {
            const q = f.input.value;
            f.fq = fold(q);
            f.hits = [];
            f.token++;

            if (f.fq) {
                const t = fold(f.ta.value || '');
                let p = t.indexOf(f.fq);
                while (p !== -1) {
                    f.hits.push(p);
                    p = t.indexOf(f.fq, p + f.fq.length);
                }
            }

            clearLayer(f);
            if (!f.fq || !f.hits.length) {
                f.pos = 0;
                updateStrip(f);
                return;
            }
            const pos = keepPos ? Math.min(Math.max(f.pos, 1), f.hits.length) : 1;
            goTo(f, pos);
        }

        function step(f, dir) {
            if (!f.hits.length) return;
            const n = f.hits.length;
            let pos = f.pos + dir;
            if (pos < 1) pos = n;
            if (pos > n) pos = 1;
            goTo(f, pos);
        }

        function reset(f) {
            f.token++;
            f.input.value = '';
            f.fq = '';
            f.hits = [];
            f.pos = 0;
            clearLayer(f);
            updateStrip(f);
        }

        // ---------- Construir la cajita de un campo ----------

        function setup(ta, anchor) {
            if (fields.has(ta)) return;

            const box = document.createElement('span');
            box.className = 'scs-cf';
            box.innerHTML = `
                <i class="fa-solid fa-magnifying-glass scs-cf-icon"></i>
                <input class="scs-cf-input" type="search" enterkeyhint="search" autocomplete="off"
                       autocapitalize="off" spellcheck="false" placeholder="Buscar...">
            `;

            const strip = document.createElement('div');
            strip.className = 'scs-cf-strip';
            strip.hidden = true;
            strip.innerHTML = `
                <span class="scs-cf-count"></span>
                <i class="scs-cf-btn scs-cf-prev fa-solid fa-chevron-up" title="Anterior"></i>
                <i class="scs-cf-btn scs-cf-next fa-solid fa-chevron-down" title="Siguiente"></i>
                <i class="scs-cf-btn scs-cf-x fa-solid fa-xmark" title="Limpiar"></i>
            `;

            const f = {
                ta,
                box,
                strip,
                input: box.querySelector('input'),
                countEl: strip.querySelector('.scs-cf-count'),
                prev: strip.querySelector('.scs-cf-prev'),
                next: strip.querySelector('.scs-cf-next'),
                fq: '',
                hits: [],
                pos: 0,
                token: 0,
                layer: [],
                raf: 0,
                timer: 0,
                editTimer: 0,
            };
            fields.set(ta, f);

            anchor.after(box);
            ta.before(strip);

            f.input.addEventListener('input', () => {
                clearTimeout(f.timer);
                f.timer = setTimeout(() => run(f, false), 220);
            });
            f.input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(f.timer);
                    if (fold(f.input.value) !== f.fq) run(f, false);
                    else step(f, e.shiftKey ? -1 : 1);
                } else if (e.key === 'Escape') {
                    reset(f);
                    f.input.blur();
                }
            });
            f.prev.addEventListener('click', () => step(f, -1));
            f.next.addEventListener('click', () => step(f, 1));
            strip.querySelector('.scs-cf-x').addEventListener('click', () => reset(f));

            // Mantener el resaltado bien puesto
            ta.addEventListener('scroll', () => { if (f.hits.length) scheduleRender(f); }, { passive: true });
            ta.addEventListener('input', () => {
                clearLayer(f);
                clearTimeout(f.editTimer);
                f.editTimer = setTimeout(() => { if (f.fq) run(f, true); }, 300);
            });
            if (typeof ResizeObserver !== 'undefined') {
                new ResizeObserver(() => { if (f.hits.length) scheduleRender(f); }).observe(ta);
            }
        }

        // Coloca una cajita junto al "?" de cada campo de la card
        function addBoxes() {
            const root = document.querySelector(CARD_ROOT);
            if (!root) return;
            root.querySelectorAll('textarea[id]').forEach((ta) => {
                if (fields.has(ta)) return;
                const max = root.querySelector(`.editor_maximize[data-for="${CSS.escape(ta.id)}"]`);
                if (!max) return;
                let anchor = max;
                const nx = max.nextElementSibling;
                if (nx && nx.classList.contains('notes-link')) anchor = nx;
                setup(ta, anchor);
            });
        }

        function init() {
            whenExists(() => document.querySelector(CARD_ROOT), () => {
                addBoxes();
                // Por si SillyTavern agrega campos mas tarde
                const root = document.querySelector(CARD_ROOT);
                let t = 0;
                new MutationObserver(() => {
                    clearTimeout(t);
                    t = setTimeout(addBoxes, 500);
                }).observe(root, { childList: true, subtree: true });
            });

            window.addEventListener('resize', () => {
                fields.forEach((f) => { if (f.hits.length) scheduleRender(f); });
            });
            if (window.visualViewport) {
                window.visualViewport.addEventListener('resize', () => {
                    fields.forEach((f) => { if (f.hits.length) scheduleRender(f); });
                });
            }

            // Al cambiar de personaje se limpia todo
            try {
                const { eventSource, event_types } = getCtx();
                const clearAll = () => fields.forEach(reset);
                eventSource.on(event_types.CHAT_CHANGED, clearAll);
                if (event_types.CHARACTER_SELECTED) eventSource.on(event_types.CHARACTER_SELECTED, clearAll);
            } catch (e) {
                console.warn('[SmartChatSearch] no pude escuchar cambios de personaje', e);
            }
        }

        return { init };
    })();

    jQuery(() => {
        chatSearch.init();
        cardSearch.init();
        console.log('[SmartChatSearch] cargada');
    });
})();
