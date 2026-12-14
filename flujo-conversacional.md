# Flujo conversacional estandarizado — Al que le quede uno

Todas las respuestas del bot siguen la misma estructura:

```
[emoji + dato clave]
[línea en blanco]
[pregunta que guía el siguiente paso]
[botones]  ← ningún mensaje termina sin botones
```

## Diagrama

```mermaid
flowchart TD
    A([Clienta escribe]) --> B0[0 · Bienvenida<br/>Ver precios · Tiempo de entrega · Asesora]
    B0 -->|Ver precios| P1[1 · Elegir marca<br/>lista «Ver marcas»]
    P1 -->|marca con varios modelos| P2[2 · Elegir modelo<br/>carrusel + «Ver modelos»]
    P1 -->|marca con 1 modelo| P3
    P2 --> P3[3 · Ficha del producto<br/>foto · precio · tallas · «Elegir talla»]
    P3 -->|talla| P4{4 · ¿Hay talla?}
    P4 -->|sí| P4S[✅ ¿Te los aparto?<br/>Sí, apártalos · Otro modelo · Asesora]
    P4 -->|no| P4N[❌ Elige otra talla] --> P4
    P4S -->|Sí, apártalos| P6[6 · 🎉 Pedido confirmado]
    P3 -->|Quiero comprarlo / carrito| P5[5 · 🛍️ ¿En qué talla?] --> P6
    P6 --> X[Ver otro modelo · Asesora]
    A -.->|no entendió| F[😅 No te entendí<br/>Ver precios · Tiempo de entrega · Asesora]
```

## Catálogo de mensajes

| Paso | Cuándo | Mensaje | Botones |
|---|---|---|---|
| 0 · Bienvenida | Saludo | ¡Hola! 👋 Soy el asistente de Al que le quede uno… ¿Qué quieres hacer? | Ver precios · Tiempo de entrega · Hablar con asesora |
| 1 · Elegir marca | Pide precio sin decir marca | 👟 ¿Qué marca o personaje buscas? | Lista «Ver marcas» (top 9 + Catálogo completo) |
| 1b · Marca sin stock | La marca no tiene modelos | 😔 Por ahora no tengo {marca} disponibles. | Lista «Ver marcas» |
| 2 · Elegir modelo | La marca tiene 2+ modelos | 👟 {Marca}: {n} modelos · {rango de precio}. ¿Cuál te gusta? | Carrusel + lista «Ver modelos» |
| 2b · Color sin stock | No hay ese color | 😔 No tengo {marca} en {color}, pero hay {n} modelos en otros colores. | Carrusel + lista «Ver modelos» |
| 3 · Producto | Eligió un modelo (lista, carrusel, carrito o texto) | 👟 {modelo} · 💲 {precio} · 📏 {tallas}. ¿Qué talla buscas? | Lista «Elegir talla» + Ver otro modelo + Asesora |
| 4 · Talla sí | La talla está en el rango | ✅ Sí hay talla {t}… ¿Te los aparto? | Sí, apártalos · Ver otro modelo · Asesora |
| 4b · Talla no | Fuera de rango | ❌ No hay talla {t} (van de la {min} a la {max}). | Lista «Elegir talla» |
| 4c · Talla por confirmar | El modelo no tiene rango en el catálogo | 📝 Anoté la talla {t}… Una asesora confirma si hay. | Sí, apártalos · Ver otro modelo · Asesora |
| 5 · Pedir talla | «Quiero comprarlo» sin talla | 🛍️ ¡Perfecto! ¿En qué talla los quieres? | Lista «Elegir talla» |
| 6 · Pedido | Tiene modelo y talla | 🎉 ¡Listo! Este es tu pedido: modelo · talla · precio | Ver otro modelo · Asesora |
| Asesora | Pide hablar con alguien | 🙋‍♀️ Una asesora te escribe en breve… | Ver precios · Tiempo de entrega |
| No entendí | Fallback | 😅 Perdón, no te entendí. ¿Qué quieres hacer? | Ver precios · Tiempo de entrega · Asesora |

## Reglas de diseño
1. **Un paso, un formato:** el mismo paso se ve igual sin importar cómo llegó la clienta.
2. **Siempre hay salida:** todo mensaje termina con botones; *Hablar con asesora* está disponible en todo el recorrido.
3. **Memoria de corto plazo:** el producto elegido, la talla y si ya dijo «lo quiero» se guardan en el contexto `producto_elegido` (5 turnos).
4. **Textos centralizados:** todos los mensajes viven en el objeto `MSG` de `api/precios.js`.
