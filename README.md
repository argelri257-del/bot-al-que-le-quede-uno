# 👟 Bot de atención a clientes — Al que le quede uno

Chatbot en español para una tienda de tenis en línea, construido con **Dialogflow ES** y un **webhook serverless en Vercel** conectado al **catálogo de Meta (WhatsApp)**.

## Qué hace
- Entiende preguntas de precio aunque la clienta escriba con faltas («cuanto cuestan los snupy negros»).
- Consulta en vivo el catálogo de Meta (precio, foto, existencia) y oculta productos agotados.
- Maneja casos incompletos: sin color, color no disponible o muchos resultados (ofrece botones para elegir).

## Arquitectura
```
Clienta ─► Dialogflow ES (intents + entidades con sinónimos y faltas)
              │ webhook (POST + header secreto)
              ▼
         Vercel /api/precios ─► Graph API de Meta (catálogo)
              │                 └─ respaldo: data/catalogo.json
              ▼
         Respuesta con precio, tallas, foto y botones
```

## Decisiones de diseño
- **Dos fuentes unidas por SKU:** el Excel define *cómo se busca* (marcas, colores, tallas); Meta define *qué se responde* (precio y existencia actuales).
- **Seguridad:** token de Meta con permiso mínimo (solo lectura del catálogo), caducidad de 60 días, guardado como variable de entorno *Sensitive*; el webhook exige un header secreto.
- **Resiliencia:** caché de 10 minutos, tiempo máximo de 3 s hacia Meta y respaldo con datos locales si Meta falla.

## Variables de entorno
| Variable | Descripción |
|---|---|
| `META_TOKEN` | Token del usuario del sistema de Meta (`catalog_management`) |
| `CATALOG_ID` | ID del catálogo de Meta |
| `WEBHOOK_SECRET` | Clave que Dialogflow envía en el header `x-webhook-secret` |

## Autora
María de Jesús Susano Argueta — Business Analyst · Lean Six Sigma Black Belt
