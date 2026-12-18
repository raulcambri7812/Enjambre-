# Malla Chat (nombre de trabajo)

Chat con tres modos: **Internet** (Supabase), **Bluetooth** (malla sin internet) y **Ambos** (puente entre los dos).

## Cómo funciona
- **Bluetooth:** cada teléfono se anuncia y escanea a la vez. Los mensajes llevan un ID y un TTL de 7: cada teléfono que recibe uno nuevo lo entrega a la app y lo reenvía a sus vecinos con TTL-1. Hasta 7 saltos.
- **Internet:** los mensajes van a la tabla `mensajes` de Supabase y llegan a todos por Realtime.
- **Ambos (puente):** lo que llega por la malla se sube a Internet y lo que llega por Internet se reparte por la malla. El mismo ID en los dos lados evita repeticiones. Un teléfono con datos conecta una malla con otra.

## Para usarlo
1. En Supabase, abre el SQL Editor y ejecuta `supabase/schema.sql`.
2. Pon la URL y la clave publishable/anon de tu proyecto en `www/config.js`.
3. Compila el APK: sube el proyecto a GitHub y corre el flujo "Compilar APK" (Actions), o usa Android Studio (`npm install`, `npm run sync`, abrir la carpeta `android`).
4. Instala el APK en 2 o más teléfonos Android y prueba.

## Límites de esta primera versión
- Solo Android. iPhone necesitaría su propio plugin en Swift.
- Un solo canal público; los mensajes por Bluetooth no van cifrados.
- La malla funciona con la app abierta. Para que siga con la pantalla apagada falta un servicio en primer plano.
- Sin límite de uso ni moderación en la tabla de Internet (cualquiera con la clave puede escribir).
- El código Bluetooth no se ha probado en teléfonos reales: puede necesitar ajustes.
