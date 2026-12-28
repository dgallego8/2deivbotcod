'use strict';

// App del equipo: inicio de sesión (Supabase), menú según el rol, QR por cuenta y registro.
// El QR lo arma la base de datos (función generar_qr) y deja el cobro anotado: un asesor
// nunca recibe el código base de las cuentas.
(() => {
  const byId = (id) => document.getElementById(id);
  const CONFIG_URL = 'data/config.json';
  // Plantilla propia de la app, a 1800x3200 (el doble de las medidas de AREA y NAME).
  const TEMPLATE_URL = 'assets/plantilla-hd.png';
  const SCALE = 2;
  const AREA = { left: 187, top: 420, width: 526, height: 526 };
  // Nombre del comercio, escrito por la app debajo de «PAGAS A».
  const NAME = { centerX: 450, baseline: 1140, maxWidth: 600, size: 44, minSize: 24, color: '#2a0b52' };
  const FONT_URL = 'assets/fonts/montserrat-700.woff2';
  const MIN_AMOUNT = 1000;
  // Un número menor que esto se entiende en miles: "150" es 150.000.
  const SHORTHAND_BELOW = 1000;
  const MAX_AMOUNT = 3000000;
  const pending = new Set();
  let templatePromise = null;
  let lastResult = null;
  let config = null;
  let supa = null;
  let me = null; // { usuario, rol, cuenta }
  let registros = [];

  function feedback(id, message, tone = '') {
    const element = byId(id);
    element.textContent = message;
    element.dataset.tone = tone;
  }

  // Mensajes claros para los errores más comunes.
  function friendly(error) {
    const message = String(error?.message || error || '');
    if (/failed to fetch|networkerror|load failed|network request failed/i.test(message)) return 'Sin conexión con el servidor. Revisa tu internet e intenta de nuevo.';
    if (/invalid login credentials/i.test(message)) return 'Usuario o contraseña incorrectos.';
    if (/failed to send a request to the edge function/i.test(message)) return 'Sin conexión con el servidor. Revisa tu internet e intenta de nuevo.';
    if (/at least 6 characters/i.test(message)) return 'La contraseña debe tener al menos 6 caracteres.';
    if (/different from the old|same_password/i.test(message)) return 'La contraseña nueva debe ser distinta de la actual.';
    if (/duplicate key|already exists|unique/i.test(message)) return 'Ya hay una cuenta con ese alias. Elige otro.';
    if (/jwt expired|invalid jwt|not authenticated|jwt/i.test(message)) return 'Tu sesión venció. Entra de nuevo.';
    return message || 'No se pudo completar la operación.';
  }

  // Ejecuta una acción evitando que se repita mientras corre; muestra el error donde corresponde.
  async function action(name, work, errorFeedback, button) {
    if (pending.has(name)) return;
    pending.add(name);
    if (button) button.disabled = true;
    try { await work(); }
    catch (error) {
      feedback(errorFeedback, friendly(error), 'error');
      if (/sesión venció/.test(friendly(error))) showLogin();
    } finally {
      pending.delete(name);
      if (button) button.disabled = false;
    }
  }

  // ---------- Código EMV: campos "id + longitud + valor" ----------
  const onlyDigits = (text) => text.replace(/\D/g, '');
  const formatAmount = (amount) => String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, '.');

  function crc16(text) {
    let crc = 0xFFFF;
    for (const byte of new TextEncoder().encode(text)) {
      crc ^= byte << 8;
      for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
  }

  // Revisa un código y dice hasta dónde llegó: 0 estructura, 1 final, 2 verificación, 3 monto, 4 correcto.
  function analyze(payload) {
    const fields = [];
    let position = 0;
    while (position < payload.length) {
      const id = payload.slice(position, position + 2);
      const lengthText = payload.slice(position + 2, position + 4);
      const length = Number(lengthText);
      if (!/^\d{2}$/.test(id) || !/^\d{2}$/.test(lengthText) || position + 4 + length > payload.length) {
        return { stage: 0, message: 'Ese texto no es un código de pago QR válido. Revisa que esté completo y sin espacios ni saltos de línea de más.' };
      }
      fields.push({ id, value: payload.slice(position + 4, position + 4 + length) });
      position += 4 + length;
    }
    const last = fields[fields.length - 1];
    if (!last || last.id !== '63' || last.value.length !== 4) return { stage: 1, message: 'El código no termina con su campo de verificación.' };
    if (crc16(payload.slice(0, -4)) !== last.value.toUpperCase()) {
      return { stage: 2, message: 'El código está incompleto o alterado: su verificación no coincide. Léelo desde la imagen del QR para evitar errores al copiar.' };
    }
    if (!fields.some((field) => field.id === '54')) return { stage: 3, message: 'El código no tiene un monto que se pueda cambiar. Usa uno generado con un valor.' };
    return { stage: 4, payload, fields };
  }

  // Devuelve los campos del código o lanza un error que explica qué está mal.
  function parseBase(text) {
    const payload = String(text).replace(/^\uFEFF/, '').trim();
    if (!payload) throw new Error('El código está vacío.');
    let best = analyze(payload);
    if (best.stage < 4 && /\s/.test(payload)) {
      // Un espacio o salto de línea de más (típico al copiar) se prueba quitándolo; solo se
      // acepta si el código resultante pasa la verificación.
      for (let index = 0; index < payload.length; index++) {
        if (!/\s/.test(payload[index])) continue;
        const attempt = analyze(payload.slice(0, index) + payload.slice(index + 1));
        if (attempt.stage === 4) { best = attempt; break; }
        if (attempt.stage > best.stage) best = attempt;
      }
    }
    if (best.stage < 4) throw new Error(best.message);
    return { payload: best.payload, fields: best.fields, merchant: best.fields.find((field) => field.id === '59')?.value.trim() || 'Comercio sin nombre' };
  }

  function subfield(fields, id, subId) {
    const field = fields.find((item) => item.id === id);
    if (!field) return '';
    let position = 0;
    while (position + 4 <= field.value.length) {
      const length = Number(field.value.slice(position + 2, position + 4));
      if (!Number.isInteger(length)) return '';
      if (field.value.slice(position, position + 2) === subId) return field.value.slice(position + 4, position + 4 + length);
      position += 4 + length;
    }
    return '';
  }

  function cleanAlias(text) {
    const alias = String(text || '').replace(/\s+/g, ' ').trim();
    if (!alias) throw new Error('Escribe un alias para reconocer la cuenta.');
    if (alias.length > 30) throw new Error('El alias puede tener hasta 30 caracteres.');
    return alias;
  }

  async function decodeImageFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const image = await new Promise((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error('No se pudo abrir esa imagen.'));
        element.src = url;
      });
      // Prueba varios tamaños: las fotos grandes se leen mejor reducidas.
      for (const side of [1600, 1000, 2400, 700]) {
        const ratio = Math.min(1, side / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const found = window.jsQR(pixels.data, pixels.width, pixels.height);
        if (found?.data) return found.data;
      }
      throw new Error('No se encontró un código QR en esa imagen.');
    } finally { URL.revokeObjectURL(url); }
  }

  // Acepta "150000", "150.500", "$ 99,999" o "75 mil". Un número corto se entiende en miles.
  function amountFrom(text) {
    if (!/^[\s$]*\d[\d.,\s]*(mil|k)?\s*$/i.test(text)) return null;
    const digits = onlyDigits(text).replace(/^0+/, '');
    if (!digits || digits.length > 9) return null;
    const amount = Number(digits);
    return amount < SHORTHAND_BELOW && amount * 1000 <= MAX_AMOUNT ? amount * 1000 : amount;
  }

  // ---------- Plantilla + QR ----------
  function loadTemplate() {
    if (!templatePromise) {
      templatePromise = new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('No se pudo cargar la plantilla.'));
        image.src = TEMPLATE_URL;
      });
      templatePromise.catch(() => { templatePromise = null; });
    }
    return templatePromise;
  }

  // Igual que renderQrCard() en botcod-main/lib/qr-card.js, dibujado en un <canvas>.
  let fontPromise = null;
  function loadFont() {
    if (!fontPromise) {
      fontPromise = (async () => {
        try {
          const face = new FontFace('MiBotTitulo', `url(${FONT_URL})`, { weight: '700' });
          document.fonts.add(await face.load());
          return 'MiBotTitulo';
        } catch { return null; }
      })();
    }
    return fontPromise;
  }

  async function drawMerchant(ctx, merchant) {
    const family = await loadFont();
    const stack = `${family ? `"${family}", ` : ''}-apple-system, "Helvetica Neue", Arial, sans-serif`;
    let size = NAME.size * SCALE;
    const setFont = () => { ctx.font = `700 ${size}px ${stack}`; };
    setFont();
    while (size > NAME.minSize * SCALE && ctx.measureText(merchant).width > NAME.maxWidth * SCALE) { size -= 2; setFont(); }
    let label = merchant;
    while (label.length > 4 && ctx.measureText(label).width > NAME.maxWidth * SCALE) label = `${label.slice(0, -2).trimEnd()}…`;
    ctx.fillStyle = NAME.color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(label, NAME.centerX * SCALE, NAME.baseline * SCALE);
  }

  async function renderQrCard(value, merchant) {
    let symbol;
    try { symbol = window.QRCodeCore.create([{ data: value, mode: 'byte' }], { errorCorrectionLevel: 'M' }); }
    catch { throw new Error('El valor no cabe en un código QR.'); }
    const size = symbol.modules.size;
    // Mismo límite que el servidor (calculado a 900x1600); luego se dibuja al doble de resolución.
    if (Math.floor(AREA.width / (size + 8)) < 3) throw new Error('El valor es demasiado largo para el espacio de esta plantilla.');
    const template = await loadTemplate();
    if (template.naturalWidth !== 900 * SCALE || template.naturalHeight !== 1600 * SCALE) throw new Error('La plantilla no tiene las dimensiones esperadas.');

    const area = { left: AREA.left * SCALE, top: AREA.top * SCALE, width: AREA.width * SCALE, height: AREA.height * SCALE };
    const scale = Math.floor(area.width / (size + 8));
    const canvas = document.createElement('canvas');
    canvas.width = template.naturalWidth;
    canvas.height = template.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(template, 0, 0);
    await drawMerchant(ctx, merchant);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(area.left, area.top, area.width, area.height);
    const qrSize = (size + 8) * scale;
    const offset = Math.floor((area.width - qrSize) / 2);
    const originX = area.left + offset + 4 * scale;
    const originY = area.top + offset + 4 * scale;
    ctx.fillStyle = '#000000';
    const data = symbol.modules.data;
    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) {
        if (data[row * size + col]) ctx.fillRect(originX + col * scale, originY + row * scale, scale, scale);
      }
    }

    // Verifica la imagen final leyendo el QR ya dibujado.
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const decoded = window.jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' });
    if (decoded?.data !== value) throw new Error('No se pudo verificar el contenido del QR generado.');
    return new Promise((resolve, reject) => {
      canvas.toBlob((result) => (result ? resolve(result) : reject(new Error('No se pudo crear la imagen.'))), 'image/png');
    });
  }

  // ---------- Mantener la pantalla encendida mientras se muestra el QR ----------
  let wakeLock = null;
  async function keepAwake() {
    if (!('wakeLock' in navigator) || wakeLock || byId('lookup-result').hidden) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { wakeLock = null; }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });

  // ---------- Compartir imagen ----------
  byId('share-button').addEventListener('click', () => action('share', async () => {
    if (!lastResult) return;
    const safeKey = lastResult.key.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'qr';
    const file = new File([lastResult.blob], `qr-${safeKey}.png`, { type: 'image/png' });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); }
      catch (error) { if (error.name !== 'AbortError') throw new Error('No se pudo compartir la imagen.'); }
      return;
    }
    // Navegadores sin menú de compartir: descarga la imagen.
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    feedback('share-feedback', 'Imagen descargada.', 'success');
  }, 'share-feedback'));

  byId('lookup-key').addEventListener('focus', (event) => event.target.select());

  // ---------- Pantallas ----------
  const show = (id, visible) => { byId(id).hidden = !visible; };

  function showSetup() {
    show('setup-card', true); show('login-card', false); show('app-view', false);
    show('intro', true); show('session-chip', false);
  }

  function showLogin() {
    me = null;
    lastResult = null;
    show('setup-card', false); show('login-card', true); show('app-view', false);
    show('intro', true); show('session-chip', false);
    byId('lookup-result').hidden = true;
  }

  function isAdmin() { return me?.rol === 'admin'; }
  const displayName = (person) => person.nombre || person.usuario;

  function showApp() {
    show('setup-card', false); show('login-card', false); show('app-view', true);
    show('intro', false); show('session-chip', true);
    byId('session-user').textContent = displayName(me);
    byId('session-role').textContent = isAdmin() ? 'Administrador' : 'Asesor';
    for (const element of document.querySelectorAll('[data-admin]')) element.hidden = !isAdmin();
    byId('reg-user-box').hidden = !isAdmin();
    document.querySelector('#reg-table th[data-col="usuario"]').hidden = !isAdmin();
    document.querySelector('#reg-table th[data-col="select"]').hidden = !isAdmin();
    byId('reg-title').textContent = isAdmin() ? 'Cobros generados' : 'Mis cobros';
    byId('reg-intro').textContent = isAdmin()
      ? 'Cada QR que se genera queda anotado aquí con su monto, su usuario y su hora.'
      : 'Los QR que has generado, con su monto y su hora. Solo lectura.';
    selectTab('generar');
  }

  function selectTab(name) {
    for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
    for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = panel.id !== `tab-${name}`;
    if (name === 'generar') prepareGenerate().catch((error) => feedback('lookup-feedback', friendly(error), 'error'));
    if (name === 'registro') loadRegistro().catch((error) => feedback('reg-feedback', friendly(error), 'error'));
    if (name === 'cuentas') loadCuentas().catch((error) => feedback('account-feedback', friendly(error), 'error'));
    if (name === 'usuarios') loadUsuarios().catch((error) => feedback('user-feedback', friendly(error), 'error'));
    if (name === 'cuenta') prepareAccount();
  }

  byId('tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('.tab');
    if (tab && !tab.hidden) selectTab(tab.dataset.tab);
  });

  // ---------- Sesión ----------
  const userToEmail = (user) => {
    const text = user.trim().toLowerCase();
    return text.includes('@') ? text : `${text}@${config.dominioUsuario || 'mibot.app'}`;
  };

  async function enter() {
    const { data, error } = await supa.rpc('mi_perfil');
    if (error) throw error;
    if (!data) { await supa.auth.signOut(); throw new Error('Tu usuario todavía no está configurado. Avísale al administrador.'); }
    if (!data.activo) { await supa.auth.signOut(); throw new Error('Tu usuario está desactivado. Avísale al administrador.'); }
    me = data;
    showApp();
  }

  byId('login-form').addEventListener('submit', (event) => {
    event.preventDefault();
    action('login', async () => {
      const user = byId('login-user').value.trim();
      const password = byId('login-password').value;
      if (!user || !password) throw new Error('Escribe tu usuario y tu contraseña.');
      feedback('login-feedback', 'Entrando…');
      const { error } = await supa.auth.signInWithPassword({ email: userToEmail(user), password });
      if (error) throw error;
      byId('login-password').value = '';
      feedback('login-feedback', '');
      await enter();
    }, 'login-feedback', byId('login-button'));
  });

  byId('logout-button').addEventListener('click', async () => {
    try { await supa.auth.signOut(); } catch { /* Sin conexión: igual se cierra aquí. */ }
    showLogin();
    feedback('login-feedback', '');
  });

  // ---------- Generar QR ----------
  let cuentasActivas = [];

  async function prepareGenerate() {
    if (isAdmin()) {
      const { data, error } = await supa.from('cuentas').select('id,alias,activa').order('creada');
      if (error) throw error;
      cuentasActivas = (data || []).filter((cuenta) => cuenta.activa);
      const select = byId('account-select');
      const current = select.value;
      select.replaceChildren(...cuentasActivas.map((cuenta) => {
        const option = document.createElement('option');
        option.value = cuenta.id;
        option.textContent = cuenta.alias;
        return option;
      }));
      if (cuentasActivas.some((cuenta) => cuenta.id === current)) select.value = current;
      show('account-picker', cuentasActivas.length > 0);
      show('account-fixed', false);
      if (!cuentasActivas.length) feedback('lookup-feedback', 'Todavía no hay cuentas activas. Agrega una en «Cuentas».', 'error');
    } else {
      show('account-picker', false);
      show('account-fixed', true);
      byId('account-fixed-name').textContent = me.cuenta || 'ninguna todavía';
      if (!me.cuenta) feedback('lookup-feedback', 'No tienes una cuenta asignada. Pídele al administrador que te asigne una.', 'error');
    }
  }

  byId('lookup-form').addEventListener('submit', (event) => {
    event.preventDefault();
    action('lookup', async () => {
      const text = byId('lookup-key').value;
      byId('lookup-result').hidden = true;
      if (!text.trim()) throw new Error('Escribe un monto.');
      const amount = amountFrom(text);
      if (amount === null) throw new Error('Escribe el monto solo con números, por ejemplo 150000.');
      if (amount < MIN_AMOUNT || amount > MAX_AMOUNT) {
        throw new Error(`Solo se generan montos entre $${formatAmount(MIN_AMOUNT)} y $${formatAmount(MAX_AMOUNT)}.`);
      }
      feedback('lookup-feedback', 'Generando el QR…');
      const account = isAdmin() ? byId('account-select').value || null : null;
      // La base de datos arma el código, lo registra y lo devuelve.
      const { data, error } = await supa.rpc('generar_qr', { p_monto: amount, p_cuenta: account });
      if (error) throw error;
      const key = formatAmount(data.monto);
      const blob = await renderQrCard(data.payload, data.comercio || 'Comercio');
      const image = byId('result-image');
      if (image.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
      image.src = URL.createObjectURL(blob);
      lastResult = { key, blob };
      byId('lookup-key').value = key;
      byId('result-key').textContent = key;
      byId('lookup-result').hidden = false;
      byId('lookup-key').blur();
      keepAwake();
      requestAnimationFrame(() => byId('lookup-result').scrollIntoView({ behavior: 'smooth', block: 'start' }));
      feedback('share-feedback', '');
      feedback('lookup-feedback', `QR verificado para $${key} · ${data.cuenta}. Quedó anotado en el registro.`, 'success');
    }, 'lookup-feedback', byId('lookup-button'));
  });

  // ---------- Registro ----------
  const money = (value) => `$${formatAmount(Math.round(Number(value)))}`;

  function sinceDate(period) {
    const now = new Date();
    if (period === 'hoy') return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (period === '7' || period === '30') return new Date(now.getTime() - Number(period) * 86400000);
    return null;
  }

  async function loadRegistro() {
    if (isAdmin()) {
      const { data } = await supa.from('perfiles').select('usuario,nombre').order('usuario');
      const select = byId('reg-user');
      const current = select.value;
      select.replaceChildren(...[{ usuario: '' }, ...(data || [])].map((row) => {
        const option = document.createElement('option');
        option.value = row.usuario;
        option.textContent = row.usuario ? displayName(row) : 'Todos';
        return option;
      }));
      select.value = current;
    }
    feedback('reg-feedback', 'Cargando…');
    let query = supa.from('registros').select('id,creado,usuario,nombre,cuenta_alias,monto').order('creado', { ascending: false }).limit(1000);
    const since = sinceDate(byId('reg-period').value);
    if (since) query = query.gte('creado', since.toISOString());
    const user = byId('reg-user').value;
    if (isAdmin() && user) query = query.eq('usuario', user);
    const { data, error } = await query;
    if (error) throw error;
    registros = data || [];
    renderRegistro();
    feedback('reg-feedback', registros.length >= 1000 ? 'Se muestran los últimos 1.000 cobros; acota el período para ver el resto.' : '');
  }

  function cell(text, className) {
    const td = document.createElement('td');
    td.textContent = text;
    if (className) td.className = className;
    return td;
  }

  const selected = new Set();

  function updateSelection() {
    byId('reg-delete').disabled = selected.size === 0;
    byId('reg-delete').textContent = selected.size ? `Borrar seleccionados (${selected.size})` : 'Borrar seleccionados';
    const all = byId('reg-select-all');
    all.checked = registros.length > 0 && selected.size === registros.length;
    all.indeterminate = selected.size > 0 && selected.size < registros.length;
  }

  function renderRegistro() {
    for (const id of [...selected]) if (!registros.some((row) => row.id === id)) selected.delete(id);
    const body = document.querySelector('#reg-table tbody');
    body.replaceChildren(...registros.map((row) => {
      const tr = document.createElement('tr');
      if (isAdmin()) {
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = selected.has(row.id);
        box.setAttribute('aria-label', `Seleccionar el cobro de ${money(row.monto)}`);
        box.addEventListener('change', () => { if (box.checked) selected.add(row.id); else selected.delete(row.id); updateSelection(); });
        const td = document.createElement('td');
        td.append(box);
        tr.append(td);
      }
      tr.append(cell(new Date(row.creado).toLocaleString('es-CO', { dateStyle: 'short', timeStyle: 'short' })));
      if (isAdmin()) tr.append(cell(displayName(row)));
      tr.append(cell(row.cuenta_alias), cell(money(row.monto), 'num'));
      return tr;
    }));
    const total = registros.reduce((sum, row) => sum + Number(row.monto), 0);
    byId('reg-total').textContent = registros.length
      ? `${registros.length} ${registros.length === 1 ? 'cobro' : 'cobros'} · ${money(total)} en total`
      : 'No hay cobros en este período.';
    const box = byId('reg-by-user');
    const byUser = new Map();
    for (const row of registros) {
      const entry = byUser.get(row.usuario) || { count: 0, sum: 0, name: displayName(row) };
      entry.count += 1; entry.sum += Number(row.monto);
      byUser.set(row.usuario, entry);
    }
    if (isAdmin() && byUser.size > 1) {
      const table = document.createElement('table');
      table.className = 'table';
      table.innerHTML = '<thead><tr><th>Usuario</th><th class="num">Cobros</th><th class="num">Total</th></tr></thead>';
      const tbody = document.createElement('tbody');
      for (const [usuario, entry] of [...byUser].sort((a, b) => b[1].sum - a[1].sum)) {
        const tr = document.createElement('tr');
        tr.append(cell(entry.name), cell(String(entry.count), 'num'), cell(money(entry.sum), 'num'));
        tbody.append(tr);
      }
      table.append(tbody);
      box.replaceChildren(table);
      box.hidden = false;
    } else { box.replaceChildren(); box.hidden = true; }
    byId('reg-csv').disabled = !registros.length;
    updateSelection();
  }

  byId('reg-select-all').addEventListener('change', (event) => {
    selected.clear();
    if (event.target.checked) for (const row of registros) selected.add(row.id);
    renderRegistro();
  });

  byId('reg-delete').addEventListener('click', () => action('borrar', async () => {
    const ids = [...selected];
    if (!ids.length) return;
    const sum = registros.filter((row) => selected.has(row.id)).reduce((total, row) => total + Number(row.monto), 0);
    if (!window.confirm(`¿Borrar ${ids.length} ${ids.length === 1 ? 'registro' : 'registros'} (${money(sum)})? No se puede deshacer.`)) return;
    const { data, error } = await supa.from('registros').delete().in('id', ids).select('id');
    if (error) throw error;
    if ((data || []).length !== ids.length) throw new Error('No se pudieron borrar todos. Actualiza e inténtalo de nuevo.');
    selected.clear();
    await loadRegistro();
    feedback('reg-feedback', `${ids.length === 1 ? 'Registro borrado' : `${ids.length} registros borrados`}.`, 'success');
  }, 'reg-feedback', byId('reg-delete')));

  byId('reg-refresh').addEventListener('click', () => action('reg', loadRegistro, 'reg-feedback', byId('reg-refresh')));
  byId('reg-period').addEventListener('change', () => action('reg', loadRegistro, 'reg-feedback'));
  byId('reg-user').addEventListener('change', () => action('reg', loadRegistro, 'reg-feedback'));

  byId('reg-csv').addEventListener('click', () => {
    const escapeCsv = (value) => `"${String(value).replace(/"/g, '""')}"`;
    const lines = [['Fecha', 'Usuario', 'Cuenta', 'Monto'].join(',')].concat(registros.map((row) => [
      escapeCsv(new Date(row.creado).toLocaleString('es-CO')), escapeCsv(displayName(row)), escapeCsv(row.cuenta_alias), Math.round(Number(row.monto)),
    ].join(',')));
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `cobros-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  });

  // ---------- Cuentas (solo administrador) ----------
  let cuentas = [];

  function smallButton(text, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-quiet';
    button.textContent = text;
    button.setAttribute('aria-label', `${text} ${label}`);
    button.addEventListener('click', onClick);
    return button;
  }

  function accountRow(cuenta) {
    let detail = 'Código con problemas';
    try {
      const base = parseBase(cuenta.codigo);
      const tag = onlyDigits(subfield(base.fields, '50', '01')).slice(-4);
      detail = tag ? `${base.merchant} · …${tag}` : base.merchant;
    } catch { /* Se muestra el aviso. */ }
    const row = document.createElement('div');
    row.className = 'dictionary-info';
    row.dataset.error = String(!cuenta.activa);
    const icon = document.createElement('span');
    icon.className = 'file-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = 'QR';
    const body = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = cuenta.alias;
    const info = document.createElement('span');
    info.textContent = `${detail} · ${cuenta.activa ? 'Activa' : 'Desactivada'}`;
    const actions = document.createElement('div');
    actions.className = 'account-actions';
    actions.append(
      smallButton('Alias', cuenta.alias, () => action('cuenta', async () => {
        const answer = window.prompt('Alias para esta cuenta:', cuenta.alias);
        if (answer === null) return;
        const alias = cleanAlias(answer);
        const { error } = await supa.from('cuentas').update({ alias }).eq('id', cuenta.id);
        if (error) throw error;
        feedback('account-feedback', 'Alias actualizado.', 'success');
        await loadCuentas();
      }, 'account-feedback')),
      smallButton(cuenta.activa ? 'Desactivar' : 'Activar', cuenta.alias, () => action('cuenta', async () => {
        const { error } = await supa.from('cuentas').update({ activa: !cuenta.activa }).eq('id', cuenta.id);
        if (error) throw error;
        feedback('account-feedback', cuenta.activa ? 'Cuenta desactivada: nadie puede generar QR con ella.' : 'Cuenta activada.', 'success');
        await loadCuentas();
      }, 'account-feedback')),
      smallButton('Eliminar', cuenta.alias, () => action('cuenta', async () => {
        if (!window.confirm(`¿Eliminar «${cuenta.alias}»? Los asesores que la tengan asignada se quedarán sin cuenta. Los cobros ya registrados se conservan.`)) return;
        const { error } = await supa.from('cuentas').delete().eq('id', cuenta.id);
        if (error) throw error;
        feedback('account-feedback', 'Cuenta eliminada.', 'success');
        await loadCuentas();
      }, 'account-feedback')),
    );
    body.append(name, info, actions);
    row.append(icon, body);
    return row;
  }

  async function loadCuentas() {
    const { data, error } = await supa.from('cuentas').select('id,alias,codigo,activa,creada').order('creada');
    if (error) throw error;
    cuentas = data || [];
    byId('account-list').replaceChildren(...(cuentas.length
      ? cuentas.map(accountRow)
      : [Object.assign(document.createElement('p'), { className: 'muted', textContent: 'Todavía no hay cuentas. Agrega la primera abajo.' })]));
  }

  byId('account-image').addEventListener('change', () => action('cuenta-imagen', async () => {
    const file = byId('account-image').files[0];
    if (!file) return;
    feedback('account-feedback', 'Leyendo el QR de la imagen…');
    const base = parseBase(await decodeImageFile(file));
    byId('account-code').value = base.payload;
    feedback('account-feedback', `QR leído: ${base.merchant}. Escribe un alias y pulsa «Guardar cuenta».`, 'success');
  }, 'account-feedback').finally(() => { byId('account-image').value = ''; }));

  byId('account-form').addEventListener('submit', (event) => {
    event.preventDefault();
    action('cuenta', async () => {
      const alias = cleanAlias(byId('account-alias').value);
      const base = parseBase(byId('account-code').value);
      const { error } = await supa.from('cuentas').insert({ alias, codigo: base.payload });
      if (error) throw error;
      byId('account-alias').value = '';
      byId('account-code').value = '';
      feedback('account-feedback', `Cuenta guardada como «${alias}» (${base.merchant}).`, 'success');
      await loadCuentas();
    }, 'account-feedback', byId('account-button'));
  });

  // ---------- Usuarios (solo administrador) ----------
  // Crear usuarios y cambiar contraseñas pide permisos que la página no tiene: lo hace una
  // función del servidor que solo deja pasar a un administrador activo.
  async function manageUsers(body) {
    const { data, error } = await supa.functions.invoke('gestionar-usuarios', { body });
    if (error) {
      let message = error.message;
      try { const detail = await error.context.json(); if (detail?.error) message = detail.error; } catch { /* Se usa el mensaje general. */ }
      throw new Error(message);
    }
    return data;
  }

  // Contraseña legible (sin l, i, o, 0, 1), por ejemplo: w3ay-5mn7-9wb8-9eu4.
  function generatePassword() {
    const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const chars = Array.from(bytes, (byte) => letters[byte % letters.length]);
    return [0, 4, 8, 12].map((start) => chars.slice(start, start + 4).join('')).join('-');
  }

  async function loadUsuarios() {
    const [{ data: perfiles, error }, { data: lista }] = await Promise.all([
      supa.from('perfiles').select('id,usuario,nombre,rol,cuenta_id,activo').order('usuario'),
      supa.from('cuentas').select('id,alias,activa').order('creada'),
    ]);
    if (error) throw error;
    const accountSelect = byId('newuser-account');
    accountSelect.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: 'Sin cuenta por ahora' }),
      ...(lista || []).filter((cuenta) => cuenta.activa).map((cuenta) => Object.assign(document.createElement('option'), { value: cuenta.id, textContent: cuenta.alias })));
    const box = byId('user-list');
    box.replaceChildren(...(perfiles || []).map((perfil) => {
      const row = document.createElement('div');
      row.className = 'dictionary-info user-row';
      const icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = perfil.rol === 'admin' ? 'AD' : 'AS';
      const body = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = perfil.nombre && perfil.nombre !== perfil.usuario ? `${perfil.nombre} (${perfil.usuario})` : perfil.usuario;
      const info = document.createElement('span');
      info.textContent = perfil.rol === 'admin' ? 'Administrador · ve y cambia todo' : 'Asesor · solo genera QR de su cuenta';
      body.append(name, info);
      const controls = document.createElement('div');
      controls.className = 'user-controls';
      const select = document.createElement('select');
      select.setAttribute('aria-label', `Cuenta de ${perfil.usuario}`);
      if (perfil.rol === 'admin') {
        select.append(Object.assign(document.createElement('option'), { textContent: 'Todas las cuentas' }));
        select.disabled = true;
      } else {
        select.append(Object.assign(document.createElement('option'), { value: '', textContent: 'Sin cuenta asignada' }));
        for (const cuenta of lista || []) {
          select.append(Object.assign(document.createElement('option'), { value: cuenta.id, textContent: cuenta.activa ? cuenta.alias : `${cuenta.alias} (desactivada)` }));
        }
        select.value = perfil.cuenta_id || '';
        select.addEventListener('change', () => action('usuario', async () => {
          const { error: failure } = await supa.from('perfiles').update({ cuenta_id: select.value || null }).eq('id', perfil.id);
          if (failure) throw failure;
          feedback('user-feedback', `Listo: ${perfil.usuario} ahora usa ${select.selectedOptions[0].textContent.toLowerCase()}.`, 'success');
        }, 'user-feedback'));
      }
      const label = document.createElement('label');
      label.className = 'check';
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = perfil.activo;
      check.disabled = perfil.usuario === me.usuario;
      check.addEventListener('change', () => action('usuario', async () => {
        const { error: failure } = await supa.from('perfiles').update({ activo: check.checked }).eq('id', perfil.id);
        if (failure) { check.checked = !check.checked; throw failure; }
        feedback('user-feedback', check.checked ? `${perfil.usuario} puede entrar de nuevo.` : `${perfil.usuario} ya no puede generar QR.`, 'success');
      }, 'user-feedback'));
      label.append(check, document.createTextNode(' Activo'));
      const reset = smallButton('Nueva contraseña', perfil.usuario, () => action('usuario', async () => {
        const answer = window.prompt(`Contraseña nueva para «${perfil.usuario}» (mínimo 6 caracteres). Déjala vacía para generar una:`, '');
        if (answer === null) return;
        const clave = answer.trim() || generatePassword();
        await manageUsers({ accion: 'clave', usuario: perfil.usuario, clave });
        feedback('user-feedback', `Contraseña de ${perfil.usuario} cambiada. La nueva es: ${clave}`, 'success');
      }, 'user-feedback'));
      controls.append(select, label, reset);
      row.append(icon, body, controls);
      return row;
    }));
  }

  byId('newuser-generate').addEventListener('click', () => { byId('newuser-pass').value = generatePassword(); });

  byId('newuser-form').addEventListener('submit', (event) => {
    event.preventDefault();
    action('usuario-nuevo', async () => {
      const usuario = byId('newuser-name').value.trim().toLowerCase();
      const clave = byId('newuser-pass').value.trim();
      if (!/^[a-z0-9][a-z0-9._-]{1,29}$/.test(usuario)) throw new Error('El usuario debe tener de 2 a 30 caracteres: letras, números, punto, guion o guion bajo, sin espacios.');
      if (clave.length < 6) throw new Error('La contraseña debe tener al menos 6 caracteres.');
      feedback('user-feedback', 'Creando el usuario…');
      await manageUsers({ accion: 'crear', usuario, clave, nombre: byId('newuser-display').value, dominio: config.dominioUsuario || 'mibot.app' });
      const account = byId('newuser-account').value;
      if (account) {
        const { error } = await supa.from('perfiles').update({ cuenta_id: account }).eq('usuario', usuario);
        if (error) throw error;
      }
      const shown = account ? byId('newuser-account').selectedOptions[0].textContent : 'ninguna todavía';
      for (const id of ['newuser-name', 'newuser-display', 'newuser-pass']) byId(id).value = '';
      await loadUsuarios();
      feedback('user-feedback', `Usuario creado: ${usuario} · contraseña: ${clave} · cuenta: ${shown}. Pásale estos datos; podrá cambiar su contraseña en «Mi cuenta».`, 'success');
    }, 'user-feedback', byId('newuser-button'));
  });

  // ---------- Mi cuenta (nombre y contraseña) ----------
  function prepareAccount() {
    byId('me-login').textContent = me.usuario;
    byId('me-name').value = me.nombre || '';
    feedback('name-feedback', '');
    feedback('password-feedback', '');
  }

  byId('name-form').addEventListener('submit', (event) => {
    event.preventDefault();
    action('nombre', async () => {
      const { data, error } = await supa.rpc('cambiar_mi_nombre', { p_nombre: byId('me-name').value });
      if (error) throw error;
      me.nombre = data?.nombre || null;
      byId('session-user').textContent = displayName(me);
      byId('me-name').value = me.nombre || '';
      feedback('name-feedback', me.nombre ? `Listo: ahora apareces como «${me.nombre}».` : 'Quitaste tu nombre: se muestra tu usuario.', 'success');
    }, 'name-feedback', byId('name-button'));
  });

  byId('password-form').addEventListener('submit', (event) => {
    event.preventDefault();
    action('clave', async () => {
      const current = byId('pw-current').value;
      const next = byId('pw-new').value;
      if (next.length < 6) throw new Error('La contraseña debe tener al menos 6 caracteres.');
      if (next !== byId('pw-new2').value) throw new Error('Las dos contraseñas nuevas no coinciden.');
      if (next === current) throw new Error('La contraseña nueva debe ser distinta de la actual.');
      // Se comprueba la contraseña actual antes de cambiarla.
      const check = await supa.auth.signInWithPassword({ email: userToEmail(me.usuario), password: current });
      if (check.error) throw new Error('La contraseña actual no es correcta.');
      const { error } = await supa.auth.updateUser({ password: next });
      if (error) throw error;
      for (const id of ['pw-current', 'pw-new', 'pw-new2']) byId(id).value = '';
      feedback('password-feedback', 'Contraseña cambiada. Úsala la próxima vez que entres.', 'success');
    }, 'password-feedback', byId('password-button'));
  });

  // ---------- Arranque ----------
  async function loadConfig() {
    try {
      const response = await fetch(CONFIG_URL, { cache: 'no-store' });
      if (!response.ok) return null;
      const file = await response.json();
      return file.supabaseUrl && file.supabaseAnonKey ? file : null;
    } catch { return null; }
  }

  async function start() {
    config = await loadConfig();
    if (!config || !window.supabase?.createClient) { showSetup(); return; }
    supa = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    });
    supa.auth.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') showLogin(); });
    try {
      const { data } = await supa.auth.getSession();
      if (data?.session) await enter(); else showLogin();
    } catch (error) {
      showLogin();
      feedback('login-feedback', friendly(error), 'error');
    }
  }

  start();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => {});
    });
  }
})();
