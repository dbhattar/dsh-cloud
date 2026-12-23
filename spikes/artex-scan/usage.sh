#!/bin/sh
export DOCKER_CONTEXT=lima-dsh-linux
docker exec spk-scan-llm-c node -e "const http=require('http');http.request({socketPath:'/run/llm-admin/admin.sock',path:'/admin/usage/9000001',headers:{authorization:'Bearer '+process.env.ADMIN_SECRET}},res=>{let t='';res.on('data',d=>t+=d);res.on('end',()=>{const j=JSON.parse(t);console.log(j.day.used)})}).end()"
