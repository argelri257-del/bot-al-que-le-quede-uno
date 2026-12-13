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
      return { ...p, precio: aNumero(m.price) ?? p.precio, foto: m.image_url || p.foto, disponible: m.availability === 'in stock' };
    })
    .filter((p) => p.disponible !== false);       // ocultar agotados
}

// ---------- 3. Buscar y armar la respuesta ----------
const pesos = (n) => `$${n.toLocaleString('es-MX')}`;
const precioTexto = (p) => (p.precio ? pesos(p.precio) : 'precio por confirmar');
const tallasTexto = (p) => (p.tallas ? `tallas ${p.tallas}` : 'pregunta por tu talla');
const nombre = (p) => `${p.modelo} ${p.color ? p.color.toLowerCase() : ''}`.trim();

// Quita acentos y mayúsculas para comparar textos
const normal = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

// Si la clienta eligió un modelo de la lista, el texto trae su nombre completo:
// buscamos ese modelo exacto (el nombre más largo que aparezca en el texto)
function modeloExacto(catalogo, textoClienta) {
  const t = normal(textoClienta);
  const candidatos = catalogo.filter((p) => t.includes(normal(nombre(p))));
  if (!candidatos.length) return [];
  const largo = Math.max(...candidatos.map((p) => nombre(p).length));
  return candidatos.filter((p) => nombre(p).length === largo);
}

function responder(catalogo, marca, color, textoClienta) {
  const exactos = modeloExacto(catalogo, textoClienta);
  if (exactos.length) {
    const lineas = exactos.map((p) => `• ${nombre(p)}: ${precioTexto(p)} (${tallasTexto(p)})`);
    return { texto: `¡Buena elección! 👟\n${lineas.join('\n')}`, tarjetas: exactos.slice(0, 3) };
  }

  // Si Dialogflow no detectó la marca, el webhook la pide (con botones de ejemplo)
  if (!marca) {
    return {
      texto: '¿De qué modelo quieres saber el precio? 👟 Por ejemplo: Snoopy, Kuromi o Converse',
      chips: ['precio snoopy', 'precio kuromi', 'precio converse'],
    };
  }

  const deMarca = catalogo.filter((p) => p.marcas.includes(marca));
  const encontrados = color ? deMarca.filter((p) => p.colores.includes(color)) : deMarca;

  if (deMarca.length === 0) {
    return { texto: `Por ahora no tengo ${marca} disponibles 😔. ¿Te muestro otros modelos?` };
  }
  if (encontrados.length === 0) {
    const otros = [...new Set(deMarca.map((p) => p.color).filter(Boolean))];
    return {
      texto: `De ${marca} no tengo en ${color} 😔, pero sí en: ${otros.join(', ')}. ¿Cuál te late?`,
      chips: [...new Set(deMarca.map(nombre))].slice(0, 10).map((n) => `precio ${n}`),
    };
  }
  if (encontrados.length <= 3) {
    const lineas = encontrados.map((p) => `• ${nombre(p)}: ${precioTexto(p)} (${tallasTexto(p)})`);
    return { texto: `Esto tengo de ${marca}${color ? ' en ' + color : ''}:\n${lineas.join('\n')}`, tarjetas: encontrados };
  }
  const precios = encontrados.filter((p) => p.precio).map((p) => p.precio);
  const min = Math.min(...precios), max = Math.max(...precios);
  const rango = !precios.length ? '' : min === max ? ` y cuestan ${pesos(min)}` : ` desde ${pesos(min)} hasta ${pesos(max)}`;
  return {
    texto: `Tengo ${encontrados.length} modelos de ${marca}${rango}. ¿Cuál quieres ver?`,
    chips: [...new Set(encontrados.map(nombre))].slice(0, 10).map((n) => `precio ${n}`),
  };
}

// ---------- 4. Formato de Dialogflow ----------
function tarjeta(p) {
  const items = [];
  if (p.foto) items.push({ type: 'image', rawUrl: p.foto, accessibilityText: nombre(p) });
  items.push({ type: 'info', title: nombre(p), subtitle: `${precioTexto(p)} · ${tallasTexto(p)}` });
  return items;
}

function formatoDialogflow({ texto, chips, tarjetas }) {
  const rich = [];
  if (tarjetas) tarjetas.forEach((p) => rich.push(tarjeta(p)));
  if (chips) rich.push([{ type: 'chips', options: chips.map((text) => ({ text })) }]);
  const mensajes = [{ text: { text: [texto] } }];
  if (rich.length) mensajes.push({ payload: { richContent: rich } });
  return { fulfillmentText: texto, fulfillmentMessages: mensajes };
}

// ---------- 5. Punto de entrada (Vercel) ----------
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(200).send('Webhook de Al que le quede uno funcionando ✅');

  // Seguridad: solo Dialogflow conoce esta clave
  const secreto = process.env.WEBHOOK_SECRET;
  if (secreto && req.headers['x-webhook-secret'] !== secreto) return res.status(401).json({ error: 'No autorizado' });

  const qr = (req.body && req.body.queryResult) || {};
  const params = qr.parameters || {};
  console.log('Pregunta:', qr.queryText, '| Parámetros:', JSON.stringify(params));

  if (qr.action !== 'precio.consultar') {
    return res.status(200).json({ fulfillmentText: qr.fulfillmentText || 'Perdón, no entendí. ¿Me lo dices de otra forma?' });
  }
  const catalogo = await catalogoActual();
  res.status(200).json(formatoDialogflow(responder(catalogo, params.personaje_marca, params.color, qr.queryText)));
};

module.exports._test = { responder, catalogoActual, aNumero };
