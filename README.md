# Dyson Spot+Scrub Ai para Homebridge

Plugin de solo lectura para el Dyson Spot+Scrub Ai (RB05). Obtiene el estado a través de MyDyson y consulta el robot cada 30 segundos cuando está conectado. Puede mostrar los sensores de HomeKit y un robot aspirador independiente mediante Matter.

## Sensores de HomeKit

| En Casa | Indicador |
| --- | --- |
| Limpieza | Sensor de movimiento activo durante una limpieza en marcha. |
| Base | Sensor de contacto cerrado cuando el robot está en la base. |
| Aviso | Sensor de contacto abierto cuando Dyson informa de un fallo que requiere atención. |
| Batería | Porcentaje y estado de carga en los detalles del accesorio. |

Una lectura caducada se muestra como sin respuesta. Los sensores admiten automatizaciones en Casa.

## Instalación y conexión

1. En **Plugins** de Homebridge, busca `@llkoull/homebridge-dyson-spotscrub` e instálalo. En una instalación global estándar también puedes usar `npm install -g @llkoull/homebridge-dyson-spotscrub` con la cuenta que administra Homebridge.
2. En **Plugins → Dyson Spot+Scrub Ai → Ajustes**, introduce el correo de MyDyson y pulsa **Enviar código**. El robot debe estar vinculado a esa cuenta en la aplicación MyDyson.
3. Introduce tu contraseña de MyDyson y el código que recibas por correo. Pulsa **Conectar MyDyson**.
4. Reinicia el puente de Dyson o Homebridge. El Dyson aparecerá en **Accesorios** y en Casa bajo tu puente emparejado. Si lo ejecutas en un puente hijo nuevo, espera a que arranque y añade a Casa el puente con su propio código QR.

El inicio de sesión usa el correo, la contraseña y un código de MyDyson. El panel no incorpora inicio de sesión directo con Apple, Google ni Facebook. El plugin guarda la sesión de MyDyson en un archivo privado en el servidor. Si caduca, vuelve a conectar la cuenta desde el mismo panel. Las copias de seguridad de Homebridge pueden contener esa sesión.

Si Casa se queda en «Conectando…» al añadir un puente hijo nuevo, espera a que Homebridge y el puente hayan terminado de arrancar antes de volver a usar el QR.

## Robot aspirador en Casa mediante Matter

1. Activa Matter en los ajustes del puente hijo de Dyson y reinícialo.
2. Cuando Homebridge detecte el robot, usa el código Matter del **robot Dyson** para añadirlo como accesorio nuevo en Casa.

El dispositivo Matter publica el estado del robot y la batería. Las órdenes de limpieza se gestionan desde MyDyson. La publicación HomeKit/HAP del puente hijo controla la visibilidad de los sensores. Las automatizaciones que usan esos sensores requieren que siga activa. [Guía de Matter de Homebridge](https://github.com/homebridge-plugins/homebridge-matter/wiki/Section-12-Robotic) · [Enlazar accesorios Matter en Casa](https://support.apple.com/es-es/102135)

## Requisitos y verificación

Homebridge 2.5 y Node.js 22.12 o posterior dentro de las versiones admitidas por Homebridge. El acceso del robot requiere conexión a MyDyson y a su intermediario MQTT.

La versión 0.1.0 se probó con Homebridge 2.5, una cuenta MyDyson, un robot RB05 y el emparejamiento del puente hijo en Casa. El protocolo se contrastó con Matterbridge Dyson Robot y sus capturas del RB05. [Matterbridge Dyson Robot](https://github.com/thoukydides/matterbridge-dyson-robot) · [Capturas del RB05](https://github.com/thoukydides/matterbridge-dyson-robot/issues/46)
