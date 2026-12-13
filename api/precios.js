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
const pesos = (n) => `$${n.toLocaleString('es-MX')}`;
const precioTexto = (p) => (p.precio ? pesos(p.precio) : 'precio por confirmar');
const tallasTexto = (p) => (p.tallas ? `tallas ${p.tallas}` : 'pregunta por tu talla');
const nombre = (p) => `${p.modelo} ${p.color ? p.color.toLowerCase() : ''}`.trim();

// Quita acentos y mayúsculas para comparar textos
const normal = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

// Si la clienta eligió un modelo de la lista, el texto trae su nombre completo:
// buscamos ese modelo exacto (el nombre más largo que aparezca en el texto)
const skuEnTexto = (txt) => ((txt || '').match(/AQ-[A-Z]\d{3}/i) || [''])[0].toUpperCase();

function modeloExacto(catalogo, textoClienta) {
  const sku = skuEnTexto(textoClienta);
  if (sku) return catalogo.filter((p) => p.sku === sku);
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
    return {
      texto: `¡Buena elección! 👟\n${lineas.join('\n')}\n\n${preguntaTalla(exactos[0])}`,
      tarjetas: exactos.slice(0, 3),
      producto: exactos[0],
      chips: chipsProducto(exactos[0]),
    };
  }

  // Si Dialogflow no detectó la marca, el webhook la pide (con botones de ejemplo)
  if (!marca) {
    return {
      texto: '¿Qué modelo te interesa? 👟 Elige una marca en "Ver opciones" o escríbeme el personaje (por ejemplo: Snoopy).',
      chips: menuMarcas(catalogo),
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
    const uno = encontrados.length === 1;
    return {
      texto: `Esto tengo de ${marca}${color ? ' en ' + color : ''}:\n${lineas.join('\n')}` +
        (uno ? `\n\n${preguntaTalla(encontrados[0])}` : '\n\n¿Cuál te gusta? Elígelo en "Ver opciones" 👇'),
      tarjetas: encontrados,
      producto: uno ? encontrados[0] : null,
      chips: uno ? chipsProducto(encontrados[0]) : encontrados.map((p) => `precio ${nombre(p)}`),
    };
  }
  const precios = encontrados.filter((p) => p.precio).map((p) => p.precio);
  const min = Math.min(...precios), max = Math.max(...precios);
  const rango = !precios.length ? '' : min === max ? ` y cuestan ${pesos(min)}` : ` desde ${pesos(min)} hasta ${pesos(max)}`;
  return {
    texto: `Tengo ${encontrados.length} modelos de ${marca}${rango}. Desliza las fotos o elige uno en "Ver opciones" 👇`,
    tarjetas: encontrados,
    chips: [...new Set(encontrados.map(nombre))].slice(0, 10).map((n) => `precio ${n}`),
  };
}

// Botones del siguiente paso para UN producto: sus tallas (si las conocemos) + otras salidas
function chipsProducto(p) {
  const r = rangoTallas(p.tallas);
  if (!r) return ['Quiero comprarlo', 'Ver otro modelo', 'Hablar con asesora'];
  const tallas = [];
  for (let t = Math.ceil(r.min); t <= r.max && tallas.length < 8; t++) tallas.push(`talla ${t}`);
  return [...tallas, 'Ver otro modelo', 'Hablar con asesora'];
}
const preguntaTalla = (p) => rangoTallas(p.tallas)
  ? '¿Qué talla buscas? Elígela en "Ver opciones" o escríbeme el número (por ejemplo: 24 o 24.5)'
  : '¿Qué talla buscas? Escríbeme el número (por ejemplo: 24)';

// Menú de marcas: las 9 con más modelos + catálogo completo
function menuMarcas(catalogo) {
  const cuenta = {};
  catalogo.forEach((p) => p.marcas.forEach((m) => { if (m !== 'disney' && m !== 'sanrio') cuenta[m] = (cuenta[m] || 0) + 1; }));
  const titulo = (m) => m.replace(/(^|[\s&])(\S)/g, (x, a, b) => a + b.toUpperCase());
  const top = Object.entries(cuenta).sort((a, b) => b[1] - a[1]).slice(0, 9).map(([m]) => `precio ${titulo(m)}`);
  return [...top, 'Ver catálogo completo'];
}

// ---------- 3b. Tallas y compra (usan el producto que la clienta estaba viendo) ----------
// "22–27" -> { min: 22, max: 27 }
function rangoTallas(txt) {
  const n = String(txt || '').match(/\d+(\.\d)?/g);
  return n && n.length >= 2 ? { min: Number(n[0]), max: Number(n[n.length - 1]) } : null;
}

function responderTalla(producto, talla, comprando) {
  if (!producto) {
    return {
      texto: `Claro 🙂 ¿De qué modelo quieres saber si hay talla ${talla || ''}? Elige una marca o escríbeme el personaje.`.replace('  ', ' '),
      chips: null, menu: true,
    };
  }
  if (!talla) return { texto: `¿Qué talla buscas de los ${nombre(producto)}? Escríbeme el número (por ejemplo: 24)`, producto };
  const r = rangoTallas(producto.tallas);
  // Si ya había dicho que lo quiere y la talla está disponible (o hay que confirmarla), cerramos el pedido
  if (comprando && (!r || (talla >= r.min && talla <= r.max))) return responderCompra(producto, talla, !r);
  if (!r) {
    return {
      texto: `Déjame confirmar si hay talla ${talla} en ${nombre(producto)} 🙏. Te comunico con una asesora para revisarlo.`,
      producto, talla, chips: ['Hablar con asesora', 'Ver otro modelo'],
    };
  }
  if (talla >= r.min && talla <= r.max) {
    return {
      texto: `¡Sí! 🙌 Los ${nombre(producto)} se manejan de la ${r.min} a la ${r.max}, así que la ${talla} sí entra.\nCuestan ${precioTexto(producto)}. ¿Te los aparto?`,
      producto, talla, chips: ['Sí, apártalos', 'Ver otro modelo', 'Hablar con asesora'],
    };
  }
  return {
    texto: `Uy 😔 los ${nombre(producto)} solo llegan de la ${r.min} a la ${r.max}, no hay ${talla}. ¿Quieres otra talla u otro modelo?`,
    producto, chips: chipsProducto(producto),
  };
}

function responderCompra(producto, talla, confirmarTalla) {
  if (!producto) {
    return { texto: '¡Con gusto! 🛍️ ¿Qué modelo te gustaría comprar? Elige una marca o escríbeme el personaje.', menu: true };
  }
  // Primero la talla: ninguna vendedora cierra un pedido sin saberla
  if (!talla) {
    const r = rangoTallas(producto.tallas);
    const rango = r ? ` (los manejamos de la ${r.min} a la ${r.max})` : '';
    return {
      texto: `¡Perfecto! 🛍️ ¿En qué talla quieres tus ${nombre(producto)}${rango}? Elígela en "Ver opciones" o escríbeme el número.`,
      producto, comprando: true, chips: r ? chipsProducto(producto) : null,
    };
  }
  const extra = confirmarTalla ? `confirmar que haya talla ${talla}, el pago y el envío` : 'confirmar el pago y el envío';
  return {
    texto: `¡Excelente elección! 🎉\nTu pedido: ${nombre(producto)} talla ${talla} — ${precioTexto(producto)}.\n\nUna asesora te escribe en breve para ${extra} 📦. ¡Gracias por comprar en Al que le quede uno!`,
    producto, talla,
  };
}

// Lee el producto que la clienta estaba viendo (Dialogflow lo guarda en el contexto "producto_elegido")
function leerContexto(qr, catalogo) {
  const ctx = (qr.outputContexts || []).find((c) => c.name.endsWith('/contexts/producto_elegido'));
  const p = (ctx && ctx.parameters) || {};
  return { producto: catalogo.find((x) => x.sku === p.sku) || null, talla: p.talla || null, comprando: p.comprando === true || p.comprando === 'true' };
}

// ---------- 4. Formato de Dialogflow ----------
function tarjeta(p) {
  const items = [];
  if (p.foto) items.push({ type: 'image', rawUrl: p.foto, accessibilityText: nombre(p) });
  items.push({ type: 'info', title: nombre(p), subtitle: `${precioTexto(p)} · ${tallasTexto(p)}` });
  return items;
}

function formatoDialogflow({ texto, chips, tarjetas, producto, talla, comprando, menu }, sesion, catalogo) {
  const rich = [];
  if (menu) chips = menuMarcas(catalogo);
  // Muchos productos: en la web solo botones; en WhatsApp, carrusel del catálogo de Meta
  const carrusel = (tarjetas || []).filter((p) => p.enMeta).slice(0, 10).map((p) => p.sku);
  if (tarjetas && tarjetas.length <= 3) tarjetas.forEach((p) => rich.push(tarjeta(p)));
  if (chips) rich.push([{ type: 'chips', options: chips.map((text) => ({ text })) }]);
  const mensajes = [{ text: { text: [texto] } }];
  const payload = {};
  if (rich.length) payload.richContent = rich;
  if (carrusel.length) payload.whatsapp = { carrusel, fotosRespaldo: tarjetas.length <= 3 };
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

// ---------- 5. Punto de entrada (Vercel) ----------
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(200).send('Webhook de Al que le quede uno funcionando ✅');

  // Seguridad: solo Dialogflow conoce esta clave
  const secreto = process.env.WEBHOOK_SECRET;
  if (secreto && req.headers['x-webhook-secret'] !== secreto) return res.status(401).json({ error: 'No autorizado' });

  const qr = (req.body && req.body.queryResult) || {};
  const params = qr.parameters || {};
  console.log('Pregunta:', qr.queryText, '| Parámetros:', JSON.stringify(params));

  const sesion = req.body.session;
  const acciones = ['precio.consultar', 'talla.consultar', 'compra.iniciar'];
  if (!acciones.includes(qr.action)) {
    return res.status(200).json({ fulfillmentText: qr.fulfillmentText || 'Perdón, no entendí. ¿Me lo dices de otra forma?' });
  }
  const catalogo = await catalogoActual();
  const ctx = leerContexto(qr, catalogo);
  let r;
  if (qr.action === 'talla.consultar') r = responderTalla(ctx.producto, Number(params.talla) || null, ctx.comprando);
  else if (qr.action === 'compra.iniciar') {
    const porSku = catalogo.find((p) => p.sku === skuEnTexto(qr.queryText));
    r = porSku ? responderCompra(porSku, null) : responderCompra(ctx.producto, ctx.talla);
  }
  else r = responder(catalogo, params.personaje_marca, params.color, qr.queryText);
  res.status(200).json(formatoDialogflow(r, sesion, catalogo));
};

module.exports._test = { formatoDialogflow, menuMarcas, chipsProducto, responder, responderTalla, responderCompra, rangoTallas, catalogoActual, aNumero };
