module Zoo.Use

open Zoo.Animals

let dog = Dog "rex"
let puppy = Puppy()
let named (thing: INamed) = Log.Write thing.Name
let speak (animal: IAnimal) =
    Log.Write(animal.Speak())
    Log.Write(animal.Speak 2)
    named animal

let animals: Animal list = [ dog; puppy ]
let all () =
    for animal in animals do
        animal.Eat "bone"
        Log.Write animal.Legs
        Log.Write animal.Name
        speak animal
        match animal with
        | :? Puppy as puppy -> puppy.Play()
        | :? Dog as dog -> Log.Write(dog.Weigh 3)
        | _ -> Log.Write(animal.Weigh())
let cage = Cage dog
let feed () = cage.Feed()
let caged () =
    let animal = cage.Animal
    animal.Learn "sit"
