/**
 * Webhook de precios — Al que le quede uno (Dialogflow ES + Vercel)
 *
 * Combina dos fuentes, unidas por SKU (en Meta se llama retailer_id):
 *   - data/catalogo.json (tu Excel): marcas, colores y tallas  -> para BUSCAR
 *   - Catálogo de Meta (Graph API): precio, foto y existencia   -> para RESPONDER
 *
 * Variables de entorno (en Vercel > Settings > Environment Variables, marcadas como Sensitive):
 *   META_TOKEN      token del usuario del sistema (permiso catalog_management)
 *   CATALOG_ID      ID de tu catálogo de Meta
 *   WEBHOOK_SECRET  clave que Dialogflow manda en un header para que nadie más use tu webhook
 */
const base = require('../data/catalogo.json');

const GRAPH = 'https://graph.facebook.com/v27.0';
const CACHE_MINUTOS = 10;
let cache = { datos: null, hora: 0 };

// ---------- 1. Leer el catálogo de Meta (con caché) ----------
async function leerMeta() {
  if (cache.datos && Date.now() - cache.hora < CACHE_MINUTOS * 60000) return cache.datos;
  if (!process.env.META_TOKEN || !process.env.CATALOG_ID) throw new Error('Faltan META_TOKEN o CATALOG_ID');

  const porSku = {};
  let url = `${GRAPH}/${process.env.CATALOG_ID}/products?fields=retailer_id,name,price,image_url,availability&limit=100&access_token=${process.env.META_TOKEN}`;
  while (url) {                                   // Meta regresa los productos por páginas
    const resp = await fetch(url, { signal: AbortSignal.timeout(3000) }); // Dialogflow espera máx. ~5 s
    const json = await resp.json();
    if (json.error) throw new Error(json.error.message);
    for (const p of json.data) porSku[p.retailer_id] = p;
    url = json.paging && json.paging.next;
  }
  cache = { datos: porSku, hora: Date.now() };
  return porSku;
}

// Entiende "$1,149.00" (formato EE. UU.) y "$1.149,00" o "$699,00" (formato latino) -> 1149 / 699
function aNumero(txt) {
  if (!txt) return null;
  let s = String(txt).replace(/[^0-9.,]/g, '');          // quita "$", "MXN", espacios
  const dec = s.match(/[.,](\d{1,2})$/);                 // ¿termina en ,00 o .00? eso son centavos
  if (dec) s = s.slice(0, -dec[0].length).replace(/[.,]/g, '') + '.' + dec[1];
  else s = s.replace(/[.,]/g, '');
  return Number(s) || null;
}

// ---------- 2. Unir Excel + Meta ----------
async function catalogoActual() {
  let meta = {};
  try {
    meta = await leerMeta();
  } catch (err) {
    console.error('No pude leer Meta, uso precios del Excel:', err.message);
  }
  return base
    .map((p) => {
      const m = meta[p.sku];
      if (!m) return p;
      return { ...p, precio: aNumero(m.price) ?? p.precio, foto: m.image_url || p.foto, disponible: m.availability === 'in stock', enMeta: true };
    })
    .filter((p) => p.disponible !== false);       // ocultar agotados
}

// ---------- 3. Buscar y armar la respuesta ----------

// =====================================================================
// 3. MENSAJES DEL BOT — todos los textos viven aquí.
//    Cada paso del flujo usa SIEMPRE la misma estructura:
//      [emoji + dato clave]  →  [línea en blanco]  →  [pregunta]  →  [botones]
//    Para cambiar cómo habla el bot, edita solo esta sección.
// =====================================================================
const TIENDA = 'Al que le quede uno';

const MSG = {
  // Paso 0 · Bienvenida
  bienvenida: () =>
    `¡Hola! 👋 Soy el asistente de ${TIENDA}.\nTe ayudo con precios, tallas y pedidos.\n\n¿Qué quieres hacer?`,

  // Paso 1 · Elegir marca
  elegirMarca: () =>
    `👟 ¿Qué marca o personaje buscas?\n\nElígelo en «Ver marcas» o escríbelo (por ejemplo: Snoopy).`,
  marcaSinStock: (marca) =>
    `😔 Por ahora no tengo ${marca} disponibles.\n\n¿Buscas otra marca? Elígela en «Ver marcas».`,

  // Paso 2 · Elegir modelo
  elegirModelo: (marca, n, rango) =>
    `👟 ${marca}: ${n} ${n === 1 ? 'modelo' : 'modelos'}${rango}.\n\n¿Cuál te gusta? Elígelo en «Ver modelos».`,
  colorSinStock: (marca, color, n) =>
    `😔 No tengo ${marca} en ${color}, pero hay ${n} ${n === 1 ? 'modelo' : 'modelos'} en otros colores.\n\n¿Cuál te gusta? Elígelo en «Ver modelos».`,

  // Paso 3 · Ficha del producto
  producto: (p) =>
    `👟 ${nombre(p)}\n💲 ${precioTexto(p)} · 📏 ${tallasTexto(p)}\n\n¿Qué talla buscas? ${pidaTalla(p)}`,

  // Paso 4 · Respuesta a la talla
  tallaSi: (p, t) =>
    `✅ Sí hay talla ${t} en ${nombre(p)}.\n💲 ${precioTexto(p)}\n\n¿Te los aparto?`,
  tallaNo: (p, t, r) =>
    `❌ No hay talla ${t} en ${nombre(p)} (van de la ${r.min} a la ${r.max}).\n\n¿Eliges otra talla? ${pidaTalla(p)}`,
  tallaPorConfirmar: (p, t) =>
    `📝 Anoté la talla ${t} para ${nombre(p)}. Una asesora confirma si hay.\n💲 ${precioTexto(p)}\n\n¿Te los aparto?`,
  tallaSinModelo: (t) =>
    `📏 Para revisar la talla ${t} necesito saber el modelo.\n\n¿Qué marca o personaje buscas? Elígelo en «Ver marcas».`,

  // Paso 5 · Comprar
  pedirTallaCompra: (p) =>
    `🛍️ ¡Perfecto! Vamos a apartar tus ${nombre(p)}.\n\n¿En qué talla los quieres? ${pidaTalla(p)}`,
  compraSinModelo: () =>
    `🛍️ ¡Con gusto! Primero elige tu modelo.\n\n¿Qué marca o personaje buscas? Elígelo en «Ver marcas».`,

  // Paso 6 · Pedido confirmado
  pedido: (p, t, porConfirmar) =>
    `🎉 ¡Listo! Este es tu pedido:\n👟 ${nombre(p)}\n📏 Talla ${t}${porConfirmar ? ' (por confirmar)' : ''}\n💲 ${precioTexto(p)}\n\n` +
    `Una asesora te escribe en breve para confirmar pago y envío 📦. ¿Quieres ver algo más?`,

  // Asesora y "no entendí"
  asesora: () =>
    `🙋‍♀️ Listo, una asesora de ${TIENDA} te escribe en breve por este chat.\n\nMientras, ¿quieres seguir viendo modelos?`,
  noEntendi: () =>
    `😅 Perdón, no te entendí.\n\n¿Qué quieres hacer?`,
};

// Botones estándar (siempre los mismos textos)
const BTN = {
  menu: ['precio', 'cuanto tarda el envio', 'Hablar con asesora'],          // Ver precios · Tiempo de entrega · Asesora
  apartar: ['Sí, apártalos', 'Ver otro modelo', 'Hablar con asesora'],
  despues: ['Ver otro modelo', 'Hablar con asesora'],
};

// =====================================================================
// 4. Ayudantes de datos
// =====================================================================
const pesos = (n) => `$${n.toLocaleString('es-MX')}`;
const precioTexto = (p) => (p.precio ? pesos(p.precio) : 'precio por confirmar');
const tallasTexto = (p) => (p.tallas ? `Tallas ${p.tallas}` : 'Tallas por confirmar');
const nombre = (p) => `${p.modelo} ${p.color ? p.color.toLowerCase() : ''}`.trim();
const normal = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const titulo = (m) => m.replace(/(^|[\s&])(\S)/g, (x, a, b) => a + b.toUpperCase());
const skuEnTexto = (txt) => ((txt || '').match(/AQ-[A-Z]\d{3}/i) || [''])[0].toUpperCase();

// "22–27" -> { min: 22, max: 27 }
function rangoTallas(txt) {
  const n = String(txt || '').match(/\d+(\.\d)?/g);
  return n && n.length >= 2 ? { min: Number(n[0]), max: Number(n[n.length - 1]) } : null;
}
const pidaTalla = (p) => (rangoTallas(p.tallas) ? 'Elígela en «Elegir talla» o escribe el número (ej. 24 o 24.5).' : 'Escribe el número (ej. 24).');

function rangoPrecios(lista) {
  const ps = lista.filter((p) => p.precio).map((p) => p.precio);
  if (!ps.length) return '';
  const min = Math.min(...ps), max = Math.max(...ps);
  return min === max ? ` · ${pesos(min)}` : ` · de ${pesos(min)} a ${pesos(max)}`;
}

// Botones de tallas de un producto (+ salidas)
function botonesTallas(p) {
  const r = rangoTallas(p.tallas);
  if (!r) return BTN.despues;
  const tallas = [];
  for (let t = Math.ceil(r.min); t <= r.max && tallas.length < 8; t++) tallas.push(`talla ${t}`);
  return [...tallas, ...BTN.despues];
}
const botonesModelos = (lista) => [...new Set(lista.map((p) => `precio ${nombre(p)}`))].slice(0, 10);

function botonesMarcas(catalogo) {
  const cuenta = {};
  catalogo.forEach((p) => p.marcas.forEach((m) => { if (m !== 'disney' && m !== 'sanrio') cuenta[m] = (cuenta[m] || 0) + 1; }));
  const top = Object.entries(cuenta).sort((a, b) => b[1] - a[1]).slice(0, 9).map(([m]) => `precio ${titulo(m)}`);
  return [...top, 'Ver catálogo completo'];
}

// Si el texto trae el nombre completo o el SKU de un modelo, lo encontramos exacto
function modeloExacto(catalogo, textoClienta) {
  const sku = skuEnTexto(textoClienta);
  if (sku) return catalogo.filter((p) => p.sku === sku);
  const t = normal(textoClienta);
  const candidatos = catalogo.filter((p) => t.includes(normal(nombre(p))));
  if (!candidatos.length) return [];
  const largo = Math.max(...candidatos.map((p) => nombre(p).length));
  return candidatos.filter((p) => nombre(p).length === largo);
}

// =====================================================================
// 5. EL FLUJO — cada función es un paso y siempre arma la misma respuesta
//    Respuesta = { texto, botones, fotos, producto, talla, comprando, carrusel }
// =====================================================================
const paso = {
  bienvenida: () => ({ texto: MSG.bienvenida(), botones: BTN.menu }),
  asesora: () => ({ texto: MSG.asesora(), botones: ['precio', 'cuanto tarda el envio'] }),
  noEntendi: () => ({ texto: MSG.noEntendi(), botones: BTN.menu }),
  elegirMarca: (cat) => ({ texto: MSG.elegirMarca(), botones: botonesMarcas(cat) }),

  // Paso 3: siempre igual, venga de donde venga (lista, carrusel, carrito o búsqueda)
  producto: (p) => ({ texto: MSG.producto(p), fotos: [p], producto: p, botones: botonesTallas(p) }),

  // Paso 2: cualquier cantidad de modelos usa el mismo formato
  elegirModelo: (marca, lista) => ({
    texto: MSG.elegirModelo(titulo(marca), lista.length, rangoPrecios(lista)),
    carrusel: lista, botones: botonesModelos(lista),
  }),
};

// Paso 1 → 2 → 3 (precio de un modelo)
function flujoPrecio(cat, marca, color, texto) {
  const exactos = modeloExacto(cat, texto);
  if (exactos.length) return paso.producto(exactos[0]);
  if (!marca) return paso.elegirMarca(cat);

  const deMarca = cat.filter((p) => p.marcas.includes(marca));
  if (!deMarca.length) return { texto: MSG.marcaSinStock(titulo(marca)), botones: botonesMarcas(cat) };

  const lista = color ? deMarca.filter((p) => p.colores.includes(color)) : deMarca;
  if (!lista.length) {
    return { texto: MSG.colorSinStock(titulo(marca), color, deMarca.length), carrusel: deMarca, botones: botonesModelos(deMarca) };
  }
  if (lista.length === 1) return paso.producto(lista[0]);
  return paso.elegirModelo(marca, lista);
}

// Paso 4 (talla)
function flujoTalla(cat, producto, talla, comprando) {
  if (!producto) return { texto: MSG.tallaSinModelo(talla || ''), botones: botonesMarcas(cat) };
  if (!talla) return paso.producto(producto);
  const r = rangoTallas(producto.tallas);
  if (r && (talla < r.min || talla > r.max)) {
    return { texto: MSG.tallaNo(producto, talla, r), producto, botones: botonesTallas(producto) };
  }
  if (comprando) return flujoCompra(cat, producto, talla);       // ya había dicho que los quiere → cerrar pedido
  return { texto: r ? MSG.tallaSi(producto, talla) : MSG.tallaPorConfirmar(producto, talla), producto, talla, botones: BTN.apartar };
}

// Paso 5 → 6 (comprar)
function flujoCompra(cat, producto, talla) {
  if (!producto) return { texto: MSG.compraSinModelo(), botones: botonesMarcas(cat) };
  if (!talla) return { texto: MSG.pedirTallaCompra(producto), producto, comprando: true, botones: botonesTallas(producto) };
  return { texto: MSG.pedido(producto, talla, !rangoTallas(producto.tallas)), producto, talla, botones: BTN.despues };
}

// Lee el producto que la clienta estaba viendo (contexto "producto_elegido")
function leerContexto(qr, catalogo) {
  const ctx = (qr.outputContexts || []).find((c) => c.name.endsWith('/contexts/producto_elegido'));
  const p = (ctx && ctx.parameters) || {};
  return {
    producto: catalogo.find((x) => x.sku === p.sku) || null,
    talla: Number(p.talla) || null,
    comprando: p.comprando === true || p.comprando === 'true',
  };
}

// =====================================================================
// 6. Formato de Dialogflow (web y WhatsApp)
// =====================================================================
function tarjeta(p) {
  const items = [];
  if (p.foto) items.push({ type: 'image', rawUrl: p.foto, accessibilityText: nombre(p) });
  items.push({ type: 'info', title: nombre(p), subtitle: `${precioTexto(p)} · ${tallasTexto(p)}` });
  return items;
}

function formatoDialogflow({ texto, botones, fotos, carrusel, producto, talla, comprando }, sesion) {
  const rich = [];
  (fotos || []).forEach((p) => rich.push(tarjeta(p)));
  if (botones && botones.length) rich.push([{ type: 'chips', options: botones.map((text) => ({ text })) }]);

  const payload = {};
  if (rich.length) payload.richContent = rich;
  const skus = (carrusel || []).filter((p) => p.enMeta).slice(0, 10).map((p) => p.sku);
  if (skus.length) payload.whatsapp = { carrusel: skus };

  const mensajes = [{ text: { text: [texto] } }];
  if (Object.keys(payload).length) mensajes.push({ payload });
  const respuesta = { fulfillmentText: texto, fulfillmentMessages: mensajes };

  if (producto && sesion) {
    // Memoria de corto plazo: los próximos 5 mensajes el bot sabe qué producto está viendo la clienta
    respuesta.outputContexts = [{
      name: `${sesion}/contexts/producto_elegido`,
      lifespanCount: 5,
      parameters: { sku: producto.sku, talla: talla || '', comprando: !!comprando },
    }];
  }
  return respuesta;
}

// =====================================================================
// 7. Punto de entrada (Vercel)
// =====================================================================
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(200).send('Webhook de Al que le quede uno funcionando ✅');

  const secreto = process.env.WEBHOOK_SECRET;
  if (secreto && req.headers['x-webhook-secret'] !== secreto) return res.status(401).json({ error: 'No autorizado' });

  const qr = (req.body && req.body.queryResult) || {};
  const params = qr.parameters || {};
  console.log('Pregunta:', qr.queryText, '| Acción:', qr.action, '| Parámetros:', JSON.stringify(params));

  const cat = await catalogoActual();
  const ctx = leerContexto(qr, cat);
  let r;
  switch (qr.action) {
    case 'input.welcome':     r = paso.bienvenida(); break;
    case 'input.unknown':     r = paso.noEntendi(); break;
    case 'asesora.contactar': r = paso.asesora(); break;
    case 'talla.consultar':   r = flujoTalla(cat, ctx.producto, Number(params.talla) || null, ctx.comprando); break;
    case 'compra.iniciar': {
      const porSku = cat.find((p) => p.sku === skuEnTexto(qr.queryText));
      r = porSku ? flujoCompra(cat, porSku, null) : flujoCompra(cat, ctx.producto, ctx.talla);
      break;
    }
    case 'precio.consultar':  r = flujoPrecio(cat, params.personaje_marca, params.color, qr.queryText); break;
    default:
      // Intents con respuesta propia en Dialogflow (envíos, ubicación…): se respeta su texto y se agregan los botones estándar
      return res.status(200).json(formatoDialogflow({ texto: qr.fulfillmentText || MSG.noEntendi(), botones: BTN.menu }));
  }
  res.status(200).json(formatoDialogflow(r, req.body.session));
};

module.exports._test = { MSG, BTN, paso, flujoPrecio, flujoTalla, flujoCompra, formatoDialogflow, rangoTallas, catalogoActual, aNumero };
