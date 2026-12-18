# Enjambre

Chat con tres modos: **Internet** (Supabase), **Bluetooth** (malla sin internet) y **Ambos** (puente entre los dos).

## Qué trae
- **Chat general** por la malla Bluetooth (hasta 7 saltos) y/o por Internet.
- **Privados cifrados de punta a punta.** Cada teléfono crea sus llaves al instalar. Los mensajes se cifran en el teléfono (ECDH P-256 + AES-GCM) y solo el destinatario los abre; los teléfonos que los reenvían y el servidor solo ven texto ilegible. El anuncio de cada usuario va firmado, así que nadie puede cambiarle el nombre. Para estar seguro de quién es quién, compara el **código de seguridad** en persona.
- **SOS:** mantén presionado el botón 1.2 s. Manda tu mensaje y tu ubicación a todos.
- **Mapa del enjambre:** tú al centro y los demás en anillos según los saltos; toca un nodo para escribirle.
- **Palomitas en los privados:** ✓ enviado, ✓✓ entregado, ✓✓ azul leído. Los acuses van cifrados igual que los mensajes.
- **Mensajes pendientes:** si el otro no está cerca, el mensaje se queda guardado en tu teléfono (3 días) y se reintenta solo cuando aparece. Los teléfonos intermedios también llevan paquetes cifrados de otros (hasta 12 h) y los sueltan al conocer gente nueva.
- **Fotos y notas de voz (solo Internet):** se cifran en el teléfono con una llave propia, se suben a Supabase Storage (bucket `adjuntos`) ya ilegibles, y la llave viaja dentro del mensaje privado cifrado. Las fotos se reducen y pierden sus datos EXIF (ubicación). Notas de hasta 60 s.
- **Segundo plano:** un servicio mantiene la malla activa con la pantalla apagada y avisa con notificación de SOS y privados nuevos.
- **Botón de pánico:** mantén presionado tu apodo (1.5 s) para borrar mensajes, contactos y tu identidad.

## Para usarlo
1. En Supabase, abre el SQL Editor y ejecuta `supabase/schema.sql`.
2. Pon la URL y la clave publishable/anon de tu proyecto en `www/config.js`.
3. Compila el APK: sube el proyecto a GitHub y corre el flujo "Compilar APK" (Actions), o usa Android Studio (`npm install`, `npm run sync`, abrir la carpeta `android`).
4. Instala el APK en 2 o más teléfonos Android. Acepta los permisos de Bluetooth, ubicación y notificaciones.
5. Para que la malla siga viva con la pantalla apagada, en Ajustes del teléfono quita la restricción de batería a Enjambre.

## Límites de esta versión
- Las fotos y la voz necesitan Internet de los dos lados. Cualquiera con la clave de Supabase puede subir archivos al bucket (están limitados a 3 MB y no se pueden leer sin la llave).
- Un privado por Bluetooth no pasa de ~1000 bytes; por eso los adjuntos no viajan por la malla.
- Los privados repetidos se detectan por su id, y el teléfono vuelve a confirmar la entrega.
- Solo Android. iPhone necesitaría su propio código nativo.
- Un solo canal público. Los mensajes del chat general y los SOS no van cifrados.
- Los privados por Bluetooth solo llegan si el otro está conectado a la malla en ese momento.
- El cifrado no cambia de llave en cada mensaje (sin secreto hacia adelante). Se ve quién le escribe a quién (no el contenido).
- Las llaves se guardan en el almacenamiento de la app, sin protección extra del teléfono.
- Cualquiera con la clave de Supabase puede escribir en las tablas, sin moderación ni límites de uso.
- El código Bluetooth y el servicio en segundo plano no se han probado en teléfonos reales: puede necesitar ajustes. Lo probado hasta ahora: el cifrado y las firmas (incluyendo mensajes alterados), la pantalla y el flujo completo con usuarios simulados.


## Grupo privado (v8)
- Ya no hay chat general abierto. Al abrir la app por primera vez se crea un grupo (código `XXXX-XXXX-XXXX`) o se entra con el código que te pasaron.
- Del código (PBKDF2-SHA256, 120 000 vueltas) salen: el nombre secreto del canal de Internet, una etiqueta de 4 bytes y la llave AES-256-GCM del grupo.
- Chat, SOS y anuncios (apodos y llaves) viajan cifrados con esa llave: `[etiqueta 4][iv 12][cifrado]`, con el tipo de paquete como dato autenticado.
- Bluetooth: el plugin nativo recibe la etiqueta (`setGrupo`); lo público de otros grupos se reenvía pero no se entrega ni notifica.
- Internet: `paquetes.canal` y `identidades.canal` llevan el id del grupo (ver `supabase/schema.sql`); cada teléfono solo escucha su canal.
- Los privados siguen cifrados de punta a punta (ECDH); además quedan dentro del canal del grupo.
- Cambiar de grupo borra del teléfono contactos y mensajes del grupo anterior.
- Límite: quien tenga el código entra. Si se filtra, se crea otro grupo y se pasa el nuevo.
