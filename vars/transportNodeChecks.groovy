def call() {
    sh 'npm ci'
    sh 'npm test'
}
