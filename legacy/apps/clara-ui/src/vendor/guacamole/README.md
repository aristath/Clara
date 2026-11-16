# Apache Guacamole browser client

`guacamole-1.6.0.min.js` is the unmodified `all.min.js` from Apache's
[guacamole-common-js 1.6.0 release artifact](https://repo.maven.apache.org/maven2/org/apache/guacamole/guacamole-common-js/1.6.0/guacamole-common-js-1.6.0.zip).
It is served locally as a Vite asset and loaded only when connecting to Desktop.
No CDN or third-party npm repackaging is used. Apache License 2.0 and upstream
NOTICE are included here. The small typed adapter covers only the API used by Clara.

Upgrade the browser artifact and `guacd` together. Re-run the protocol/authentication
and real-browser desktop tests, then verify an actual GNOME RDP connection.
