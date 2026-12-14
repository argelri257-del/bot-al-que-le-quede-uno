/**
 * Puente WhatsApp <-> Dialogflow — Al que le quede uno
 *
 * 1. Meta (WhatsApp Cloud API) manda aquí cada mensaje que recibe tu número.
 * 2. Este código se lo pasa a Dialogflow (detectIntent).
 * 3. Dialogflow entiende, llama a /api/precios si hace falta, y responde.
 * 4. Este código convierte la respuesta a formato WhatsApp (texto, fotos, botones o lista) y la envía.
 *
 * Variables de entorno (todas como Secret en Vercel):
 *   WA_TOKEN             token de acceso de WhatsApp (de tu app de Meta)
 *   WA_PHONE_NUMBER_ID   ID del número de WhatsApp (en "API Setup")
 *   WA_VERIFY_TOKEN      palabra que tú inventas para que Meta verifique el webhook
 *   DIALOGFLOW_PROJECT   ID del proyecto de Dialogflow (newagent-hcjr)
 *   GOOGLE_CLIENT_EMAIL  "client_email" del archivo JSON de la cuenta de servicio
 *   GOOGLE_PRIVATE_KEY   "private_key" del mismo archivo JSON
 */
const crypto = require('crypto');

const GRAPH = 'https://graph.facebook.com/v27.0';

// ---------- 1. Permiso para hablar con Dialogflow (token de Google, con caché) ----------
let googleToken = { valor: null, vence: 0 };

async function tokenGoogle() {
  if (googleToken.valor && Date.now() < googleToken.vence) return googleToken.valor;
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const ahora = Math.floor(Date.now() / 1000);
  const encabezado = b64({ alg: 'RS256', typ: 'JWT' });
  const datos = b64({
    iss: process.env.GOOGLE_CLIENT_EMAIL,
    scope: 'https://www.googleapis.com/auth/dialogflow',
    aud: 'https://oauth2.googleapis.com/token',
    iat: ahora,
    exp: ahora + 3600,
  });
  const llave = process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n');
  const firma = crypto.createSign('RSA-SHA256').update(`${encabezado}.${datos}`).sign(llave, 'base64url');

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${encabezado}.${datos}.${firma}`,
    }),
  });
  const json = await resp.json();
  if (!json.access_token) throw new Error('Google no dio token: ' + JSON.stringify(json));
  googleToken = { valor: json.access_token, vence: Date.now() + 50 * 60000 };
  return googleToken.valor;
}

// ---------- 2. Preguntarle a Dialogflow ----------
async function preguntarDialogflow(texto, telefono) {
  // Una sesión por clienta: así Dialogflow recuerda el contexto (ej. si le preguntó el modelo)
  const sesion = crypto.createHash('sha256').update(telefono).digest('hex').slice(0, 32);
  const url = `https://dialogflow.googleapis.com/v2/projects/${process.env.DIALOGFLOW_PROJECT}/agent/sessions/${sesion}:detectIntent`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await tokenGoogle()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ queryInput: { text: { text: texto, languageCode: 'es' } } }),
  });
  const json = await resp.json();
  if (json.error) throw new Error('Dialogflow: ' + json.error.message);
  return json.queryResult;
}

// ---------- 3. Convertir la respuesta de Dialogflow a mensajes de WhatsApp ----------
const corta = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function aMensajesWhatsApp(qr) {
  const mensajes = [];
  let texto = '';
  let opciones = [];
  const fotos = [];
  let whatsappExtra = null;

  for (const m of qr.fulfillmentMessages || []) {
    if (m.text && m.text.text && !texto) texto = m.text.text.join('\n');
    if (m.payload && m.payload.whatsapp) whatsappExtra = m.payload.whatsapp;
    const rich = m.payload && m.payload.richContent;
    if (rich) {
      for (const grupo of rich) {
        let foto = null;
        for (const item of grupo) {
          if (item.type === 'image') foto = { link: item.rawUrl };
          if (item.type === 'info' && foto) foto.caption = `${item.title}\n${item.subtitle || ''}`.trim();
          if (item.type === 'chips') opciones = item.options.map((o) => o.text);
        }
        if (foto) fotos.push(foto);
      }
    }
  }
  if (!texto) texto = qr.fulfillmentText || 'Perdón, no entendí. ¿Me lo dices de otra forma?';

  // Si Dialogflow no entendió (fallback), nunca dejamos a la clienta sin salida
  const MENU = ['precio', 'cuanto tarda el envio', 'Hablar con asesora'];
  if (qr.intent && qr.intent.isFallback && !opciones.length) {
    texto = '😅 Perdón, no te entendí.\n\n¿Qué quieres hacer?';
    opciones = MENU;
  }
  // Regla del flujo: ningún mensaje termina sin botones
  if (!opciones.length) opciones = MENU;

  // Lo que ve la clienta en el botón/lista (sin "precio"); el id sí lo lleva para que Dialogflow entienda
  const ETIQUETAS = { precio: 'Ver precios', 'cuanto tarda el envio': 'Tiempo de entrega', 'Ver catálogo completo': '📒 Catálogo completo', 'Hablar con asesora': 'Hablar con asesora' };
  const etiqueta = (o) => ETIQUETAS[o] || o.replace(/^precio\s+/i, '');
  const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  // Carrusel del catálogo de Meta (2 a 10 productos). Si Meta lo rechaza, se mandan las fotos.
  const skus = (whatsappExtra && whatsappExtra.carrusel) || [];
  const fotosMsgs = fotos.slice(0, 3).map((f) => ({ type: 'image', image: f }));
  if (skus.length >= 2 && process.env.CATALOG_ID) {
    mensajes.push({
      type: 'interactive',
      interactive: {
        type: 'carousel',
        body: { text: 'Desliza para ver los modelos 👉' },
        action: { cards: skus.map((sku, i) => ({ card_index: i, type: 'product', action: { product_retailer_id: sku, catalog_id: process.env.CATALOG_ID } })) },
      },
      _respaldo: fotosMsgs,
    });
  } else {
    fotosMsgs.forEach((f) => mensajes.push(f));
  }

  if (opciones.length === 0) {
    mensajes.push({ type: 'text', text: { body: texto } });
  } else if (opciones.length <= 3 && opciones.every((o) => etiqueta(o).length <= 20)) {
    // Botones de respuesta rápida (máximo 3, título de 20 caracteres)
    mensajes.push({
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: corta(texto, 1024) },
        action: { buttons: opciones.map((o) => ({ type: 'reply', reply: { id: corta(o, 256), title: corta(capital(etiqueta(o)), 20) } })) },
      },
    });
  } else {
    // Si todas las opciones empiezan igual (ej. "Converse Chuck Taylor ..."), eso va de encabezado
    // y cada opción muestra solo lo que la distingue ("Negro", "Vino"...). Así nada se corta.
    const SALIDAS = ['Ver otro modelo', 'Hablar con asesora', 'Ver catálogo completo', 'Quiero comprarlo', 'Sí, apártalos'];
    const palabras = opciones.filter((o) => !SALIDAS.includes(o)).map((o) => etiqueta(o).split(' '));
    let n = 0;
    while (palabras.length > 1 && palabras.every((p) => p.length > n && p[n].toLowerCase() === palabras[0][n].toLowerCase())) n++;
    const comun = n > 0 && !/^talla$/i.test(palabras[0][0]) ? palabras[0].slice(0, n).join(' ') : '';
    const sinPrefijo = (o) => {
      const e = etiqueta(o);
      if (!comun || SALIDAS.includes(o)) return e;
      const resto = e.split(' ').slice(n).join(' ');
      return resto || e;                     // si no queda nada (ej. "Converse Chuck Taylor"), se deja completo
    };
    // Lista desplegable (máximo 10 opciones, título de 24 caracteres)
    mensajes.push({
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: corta(texto, 1024) },
        action: {
          button: nombreBoton(opciones),
          sections: [{ title: corta(comun ? capital(comun) : tituloLista(opciones), 24), rows: opciones.slice(0, 10).map((o) => ({ id: corta(o, 200), title: corta(capital(sinPrefijo(o)), 24) })) }],
        },
      },
    });
  }
  return mensajes;
}

// Texto del botón que abre la lista (máx. 20 caracteres) según lo que contiene
function nombreBoton(opciones) {
  if (opciones.some((o) => /^talla\s/i.test(o))) return '👟 Elegir talla';
  if (opciones.includes('Ver catálogo completo')) return '🏷️ Ver marcas';
  return '👀 Ver modelos';
}
function tituloLista(opciones) {
  if (opciones.some((o) => /^talla\s/i.test(o))) return 'Tallas disponibles';
  if (opciones.includes('Ver catálogo completo')) return 'Marcas';
  return 'Modelos';
}

// ---------- 4. Enviar por WhatsApp ----------
// Los celulares de México llegan como 521XXXXXXXXXX, pero WhatsApp pide enviarles a 52XXXXXXXXXX
const normalizar = (tel) => (/^521\d{10}$/.test(tel) ? '52' + tel.slice(3) : tel);

async function enviar(telefono, mensaje) {
  telefono = normalizar(telefono);
  const { _respaldo, ...limpio } = mensaje;
  const resp = await fetch(`${GRAPH}/${process.env.WA_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: telefono, ...limpio }),
  });
  const json = await resp.json();
  if (json.error) {
    console.error('Error al enviar a WhatsApp:', json.error.message);
    if (_respaldo) for (const r of _respaldo) await enviar(telefono, r);   // plan B: fotos sueltas
    return false;
  }
  return true;
}

// Catálogo completo de Meta (botón "Ver catálogo")
async function enviarCatalogo(telefono) {
  const ok = await enviar(telefono, {
    type: 'interactive',
    interactive: {
      type: 'catalog_message',
      body: { text: 'Aquí está todo nuestro catálogo 👟. Toca "Ver catálogo", agrega lo que te guste al carrito y envíamelo.' },
      action: { name: 'catalog_message', parameters: { thumbnail_product_retailer_id: process.env.WA_CATALOG_THUMB || 'AQ-D001' } },
    },
  });
  if (!ok) await enviar(telefono, { type: 'text', text: { body: 'Por ahora no pude abrir el catálogo 😥. Escríbeme una marca o personaje (por ejemplo: Snoopy) y te muestro los modelos.' } });
}

// ---------- 5. Leer el mensaje que llegó ----------
function leerMensaje(body) {
  const valor = body && body.entry && body.entry[0] && body.entry[0].changes && body.entry[0].changes[0].value;
  const msg = valor && valor.messages && valor.messages[0];
  if (!msg) return null;                       // avisos de "entregado/leído": se ignoran
  let texto = null;
  if (msg.type === 'text') {
    texto = msg.text.body;
    // Un número suelto como "24" o "24.5" es una talla
    const n = texto.trim().match(/^(\d{2})(?:[.,](5))?$/);
    if (n) texto = `talla ${n[1]}${n[2] ? '.5' : ''}`;
  }
  if (msg.type === 'order' && msg.order && msg.order.product_items && msg.order.product_items.length) {
    texto = `quiero comprar ${msg.order.product_items[0].product_retailer_id}`;   // carrito enviado desde el catálogo
  }
  if (msg.type === 'interactive') {
    const r = msg.interactive.button_reply || msg.interactive.list_reply;
    texto = r && r.id;                         // al tocar un botón mandamos el texto completo de la opción
  }
  return { telefono: msg.from, texto };
}

// ---------- 6. Punto de entrada ----------
module.exports = async (req, res) => {
  // Verificación inicial: Meta comprueba que el webhook es tuyo
  if (req.method === 'GET') {
    const q = req.query || {};
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === process.env.WA_VERIFY_TOKEN) {
      return res.status(200).send(q['hub.challenge']);
    }
    return res.status(403).send('Token de verificación incorrecto');
  }

  const entrada = leerMensaje(req.body);
  if (!entrada) return res.status(200).send('ok');

  try {
    if (!entrada.texto) {
      await enviar(entrada.telefono, { type: 'text', text: { body: 'Por ahora solo entiendo mensajes de texto 🙂. ¿En qué te ayudo?' } });
    } else {
      console.log('WhatsApp de', entrada.telefono.slice(-4), ':', entrada.texto);
      if (/^ver cat[aá]logo( completo)?$/i.test(entrada.texto.trim())) {
        await enviarCatalogo(entrada.telefono);
      } else {
        const qr = await preguntarDialogflow(entrada.texto, entrada.telefono);
        for (const m of aMensajesWhatsApp(qr)) await enviar(entrada.telefono, m);
      }
    }
  } catch (err) {
    console.error(err.message);
    await enviar(entrada.telefono, { type: 'text', text: { body: 'Tuve un problema técnico 😥. En un momento te atiende una persona.' } });
  }
  res.status(200).send('ok');                   // siempre 200 para que Meta no reintente
};

module.exports._test = { aMensajesWhatsApp, leerMensaje };
