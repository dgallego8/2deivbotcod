# Usuarios, cuentas y registro (Supabase)

La página usa **Supabase** (gratis) para tener usuarios con contraseña, saber quién genera cada QR y guardar el registro. Tú eres el **administrador**; los **asesores** solo pueden generar el QR de la cuenta que les asignes.

## Qué puede cada uno

| | Administrador | Asesor |
|---|---|---|
| Generar QR | De cualquier cuenta | Solo de su cuenta asignada |
| Ver el código base de las cuentas | Sí | **No** (nunca lo recibe) |
| Ver el registro de cobros | De todos, con filtros y CSV | Solo los suyos (solo lectura) |
| Agregar, renombrar, desactivar o eliminar cuentas | Sí | No |
| Asignar cuentas, activar o desactivar usuarios, **crear usuarios** y poner contraseñas nuevas | Sí | No |
| Cambiar su propio nombre y su contraseña («Mi cuenta») | Sí | Sí |

Cada QR que se genera queda anotado con su monto, su usuario, su cuenta y su hora. El asesor no puede borrar ni inventar registros.

## Puesta en marcha (una sola vez)

1. **Crear el proyecto.** En <https://supabase.com> crea una cuenta y un proyecto nuevo (plan gratuito). Guarda la contraseña de la base de datos.
2. **Cerrar el registro.** En *Authentication* → *Sign In / Providers* (o *Settings*):
   - desactiva **Confirm email**, y
   - desactiva **Allow new users to sign up**, para que solo tú puedas crear usuarios.
3. **Crear las tablas.** En *SQL Editor* → *New query*, pega todo `supabase/setup.sql` y pulsa **Run**. Se puede volver a correr sin problema.
4. **Crear el primer usuario (el administrador).** En *Authentication* → *Users* → *Add user* → *Create new user*. Escribe un correo con la forma `usuario@mibot.app` y una contraseña larga, y marca **Auto Confirm User**. Por ejemplo `admin@mibot.app`. **Los demás los creas desde la página**, en *Usuarios* → *Agregar un usuario*. **El usuario con el que entran es lo que va antes de la @** (`admin`, `asesor1`…). Si cambias `mibot.app`, cámbialo también en `pwa/data/config.json` (`dominioUsuario`).
5. **Volverte administrador.** En *SQL Editor* corre:
   ```sql
   update public.perfiles set rol = 'admin' where usuario = 'admin';
   ```
6. **Conectar la página.** En *Project Settings* → *API* copia el **Project URL** y la clave **anon public**, y pégalos en `pwa/data/config.json`:
   ```json
   { "supabaseUrl": "https://xxxx.supabase.co", "supabaseAnonKey": "eyJ…", "dominioUsuario": "mibot.app" }
   ```
   La clave *anon* es pública por diseño: lo que protege los datos son los permisos de la base de datos. **Nunca uses la clave `service_role`.**
7. **Publicar la función de usuarios.** Crear usuarios exige permisos que la página no tiene, así que lo hace una función del servidor (`supabase/functions/gestionar-usuarios`) que solo deja pasar a un administrador activo. Se publica en *Edge Functions* → *Deploy a new function* con ese archivo, con la verificación de JWT activada.
8. **Publicar la página.** Al hacer merge, el flujo de GitHub Pages publica la página.
9. **Cargar las cuentas.** Entra como `admin`, abre **Cuentas** y agrégalas con su alias (pegando el código o leyendo una imagen de su QR). Después, en **Usuarios**, asigna una cuenta a cada asesor.

## Lo que hay que saber

- **Se necesita internet** para entrar y para generar cada QR (el QR lo arma el servidor). Ya no funciona sin conexión.
- **Intentos fallidos.** Supabase los limita. Usa contraseñas largas y distintas: una de 4 dígitos se adivina con paciencia.
- **Quitar a un asesor.** Desmarca **Activo** en *Usuarios*: deja de poder generar al instante. Si además quieres borrarlo, hazlo en Supabase, en *Authentication* → *Users*.
- **Contraseñas.** Mínimo 6 caracteres (lo exige Supabase). Cada persona la cambia en **Mi cuenta**; el administrador puede poner una nueva con **Nueva contraseña** en *Usuarios*.
- **El nombre en el registro** es el que tenía la persona al momento del cobro.
- **Límite honesto.** El asesor recibe el texto del QR que genera (lo necesita para dibujarlo). Si alguien lo modificara por fuera de la página, ese cambio no quedaría en el registro. Lo que **sí** queda siempre anotado es todo QR pedido a través del servidor, y el asesor nunca ve ni puede pedir el código base de otras cuentas.
- **Los códigos que ya estaban en GitHub.** Antes de este cambio, los códigos de las cuentas estaban en el repositorio público (`pwa/data/codigo-base.txt`). Se quitaron de la versión actual, pero **siguen en el historial** de GitHub. Si no quieres que nadie pueda verlos ahí, hay que reiniciar el historial o pasar el repositorio a privado.
- **Plan gratuito.** Supabase puede pausar un proyecto gratuito que no se use durante una semana; se reactiva desde su panel.
