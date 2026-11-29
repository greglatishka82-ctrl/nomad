FROM gt-wishes-admin:20261120
COPY admin/frontend-overlay/index.html /usr/share/nginx/html/index.html
COPY admin/frontend-overlay/page-faq-admin.js /usr/share/nginx/html/page-faq-admin.js
