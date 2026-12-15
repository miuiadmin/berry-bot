# This location serves only public, immutable signed OTA data; never the staging directory.
location ^~ /ota/ {
    if ($uri !~ "^/ota/(latest/ota[.]json|[0-9]+[.][0-9]+[.][0-9]+/(ota[.]json|berry-bot-(darwin-(arm64|x64)|linux-(arm64|x64-baseline)|windows-x64)-[0-9]+[.][0-9]+[.][0-9]+[.]tar[.]gz))$") { return 404; }
    alias /var/www/berry-ota/;
    add_header Cache-Control "no-cache" always;
    add_header X-Content-Type-Options nosniff always;
    limit_except GET { deny all; }
    autoindex off;
    gzip off;
}
